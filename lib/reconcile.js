// Catch-up pass for review transitions that GitHub dropped. See the
// README for when it acts and when it stands down.

const loadCourt = require('./court.js');

const catchUpWindowMs = 24 * 60 * 60 * 1000;
const courtMovingStates = ['approved', 'changes_requested', 'commented'];
const anyReviewAge = 0; // the epoch, so no review is too old to act on

// `requested` is the pull request number of a manual dispatch, or empty
// for a pass over recently updated pull requests. `now` is injectable so
// tests control the catch-up window.
module.exports = async function ({ github, context, core, requested = '', now = Date.now }) {
  const court = await loadCourt({ github, context, core });
  const { owner, repo } = context.repo;

  // The latest review by a flow participant (the author or a pool
  // member). Reviews from anybody else never move the court.
  function latestFlowReview(reviews, author) {
    for (let i = reviews.length - 1; i >= 0; i--) {
      const review = reviews[i];
      const login = review.user && review.user.login;
      if (!login || !courtMovingStates.includes((review.state || '').toLowerCase())) {
        continue;
      }
      if (court.inPool(login) || court.eq(login, author)) {
        return review;
      }
    }
    return null;
  }

  // Whether something decided the court at or after the lost review of
  // `transition`, so this pass has nothing to correct. `holder` is the
  // current assignee when a late handler could have set it, and null
  // otherwise.
  //
  // A review requested from a pool member after the review counts when
  // the review hands the ball to the author. That request would have
  // moved it on to the requested member, so the court is no longer the
  // one the review alone would leave. When the review hands the ball to
  // a pool member, a later request moves nothing and does not count.
  // Neither does a request made once the author has replied, because the
  // replies already gave the ball to the reviewer. That covers the author
  // asking the same reviewer to look again. A request that is merely
  // pending does not count either. Code owners listed one by one each
  // get a request when the pull request opens, and it stays pending
  // until they review, so its presence says nothing about the review.
  //
  // An assignee change counts, including the one an earlier pass made,
  // which keeps a maintainer who moves the ball back by hand from being
  // overridden. So does the pull request leaving draft.
  //
  // One assignee change is not a newer decision. A handler that was
  // triggered before the review can finish after it and assign `holder`,
  // which produces the state this pass corrects. Those changes are
  // ignored unless the assignee the review hands the ball to commented
  // after the review, since that comment is then what moved the ball.
  async function courtDecidedSince(pr, transition, holder) {
    const { lost: review, handsTo: target, repliedAt } = transition;
    const sinceMs = Date.parse(review.submitted_at);
    const isRecent = item => Date.parse(item.created_at) >= sinceMs;
    const events = (await github.paginate(github.rest.issues.listEvents, {
      owner, repo, issue_number: pr.number, per_page: 100,
    })).filter(isRecent);

    const beforeReplies = e =>
      repliedAt === null || Date.parse(e.created_at) < Date.parse(repliedAt);
    const requestsPoolMember = e => e.event === 'review_requested' &&
      e.requested_reviewer && court.inPool(e.requested_reviewer.login);
    if (court.eq(target, pr.user.login) &&
        events.some(e => requestsPoolMember(e) && beforeReplies(e))) {
      return true;
    }

    const courtEvents = events.filter(e =>
      ['assigned', 'unassigned', 'ready_for_review'].includes(e.event));
    if (courtEvents.length === 0) {
      return false;
    }
    // Without a stale assignee that a late handler could have set, any
    // change after the review is somebody's decision.
    if (holder === null) {
      return true;
    }

    // On these events `assigner` is who made the change, while `actor`
    // repeats the assignee.
    const setsUpTransition = e =>
      e.assigner && court.isBot(e.assigner) && e.assignee && (
        (e.event === 'assigned' && court.eq(e.assignee.login, holder)) ||
        (e.event === 'unassigned' && court.eq(e.assignee.login, target)));
    if (!courtEvents.every(setsUpTransition)) {
      return true;
    }

    // `since` filters on the last update, so an edited older comment is
    // listed too and has to be left out.
    const comments = await github.paginate(github.rest.issues.listComments, {
      owner, repo, issue_number: pr.number, since: review.submitted_at, per_page: 100,
    });
    return comments.some(c =>
      isRecent(c) && c.user && court.eq(c.user.login, target));
  }

  // The move this pass makes sure happened, or null when the latest
  // review moves no court. `lost` is the review whose move may have been
  // dropped, `handsTo` the assignee that review hands the ball to, and
  // `to` the assignee the ball belongs with now. `repliedAt` is when the
  // author first replied to `lost`, or null when `lost` is the latest
  // review.
  //
  // `handsTo` and `to` differ in one case. The author's replies hand the
  // ball to the last reviewer only while the author holds it. When the
  // author does not, the replies moved nothing, and what may be lost is
  // the pool member's review they answer. Applied, that review gives the
  // ball to the reviewer on an approval. On anything else it gives it to
  // the author, and the replies then hand it to the reviewer. Both end
  // with the reviewer.
  function transitionFor(pr, review, reviews, holds) {
    const author = pr.user.login;
    // Approve assigns the reviewer (a maintainer merges), otherwise the
    // author owns it.
    const handsTo = r =>
      r.state.toLowerCase() === 'approved' ? r.user.login : author;

    if (!court.eq(review.user.login, author)) {
      return { lost: review, handsTo: handsTo(review), to: handsTo(review), repliedAt: null };
    }

    // Self-reviews are always "commented" and mostly carry replies to
    // review threads.
    if (review.state.toLowerCase() !== 'commented') {
      return null;
    }
    // The review the author's replies answer, whatever its state.
    const answered = court.lastPoolReview(pr, reviews);
    if (answered === null) {
      return null;
    }
    const reviewer = answered.user.login;
    if (holds(author)) {
      return { lost: review, handsTo: reviewer, to: reviewer, repliedAt: null };
    }
    if (!courtMovingStates.includes((answered.state || '').toLowerCase())) {
      return null;
    }
    const firstReply = reviews.slice(reviews.indexOf(answered) + 1)
      .find(r => r.user && court.eq(r.user.login, author));
    return {
      lost: answered, handsTo: handsTo(answered), to: reviewer,
      repliedAt: firstReply.submitted_at,
    };
  }

  // `reviewCutoff` is the oldest review submission this pass acts on, in
  // milliseconds. The pull request is fetched here because the listing
  // snapshot can be stale by the time its turn comes.
  async function reconcile(prNumber, reviewCutoff) {
    const { data: pr } = await github.rest.pulls.get({
      owner, repo, pull_number: prNumber,
    });
    const author = pr.user.login;
    if (court.isBot(pr.user)) {
      core.info(`PR #${pr.number} authored by bot ${author}, skipping.`);
      return;
    }
    if (pr.state !== 'open' || pr.draft) {
      core.info(`PR #${pr.number} is ${pr.draft ? 'a draft' : pr.state}, skipping.`);
      return;
    }

    // An ambiguous court is left alone, as in the handlers. An empty one
    // is not ambiguous. apply.js assigns for a pool member's review when
    // nobody holds the ball, so this pass does too, and `holder` is null
    // from here on in that case.
    const holder = court.courtHolder(pr);
    if (holder === null && !court.courtIsEmpty(pr)) {
      core.info(`PR #${pr.number} has no unambiguous ball holder, skipping.`);
      return;
    }
    const holds = login => holder !== null && court.eq(holder, login);
    const holderName = holder ?? 'nobody';

    const reviews = await github.paginate(github.rest.pulls.listReviews, {
      owner, repo, pull_number: pr.number, per_page: 100,
    });
    const review = latestFlowReview(reviews, author);
    if (review === null) {
      core.info(`PR #${pr.number} has no review from a flow participant, skipping.`);
      return;
    }
    const transition = transitionFor(pr, review, reviews, holds);
    if (transition === null) {
      core.info(`Latest review on PR #${pr.number} moves no court, skipping.`);
      return;
    }
    const { lost } = transition;
    if (Date.parse(lost.submitted_at) < reviewCutoff) {
      core.info(`The review to reconcile on PR #${pr.number} predates the catch-up window, skipping.`);
      return;
    }

    // A review on an older commit means a push came after it, and the
    // synchronize handler decided the court for that push. A review
    // started before a push and submitted after it is skipped too, which
    // leaves the ball with the maintainer.
    if (lost.commit_id !== pr.head.sha) {
      core.info(`PR #${pr.number} was pushed to after the review to reconcile, skipping.`);
      return;
    }
    if (holds(transition.to)) {
      core.info(`PR #${pr.number} is already assigned to ${holder}, skipping.`);
      return;
    }

    // A late handler can only explain the current assignee when the lost
    // review is the latest one. With replies after it, the handlers for
    // those replies may have run as well, and an assignment by one of
    // them cannot be told apart from a late one. Any assignee change then
    // counts as a decision. That is on purpose, and it leaves one case
    // unrepaired, where the replies were dropped too and a late handler
    // set the assignee.
    const staleHolder = lost === review ? holder : null;
    if (await courtDecidedSince(pr, transition, staleHolder)) {
      core.info(`PR #${pr.number} had its court decided after the review to reconcile, skipping.`);
      return;
    }

    const state = lost.state.toLowerCase();
    core.info(`On PR #${pr.number} the ${state} review by ${lost.user.login} was never applied, the ball is with ${holderName}.`);
    await court.setCourt(pr, transition.to);
  }

  // A dispatch names one pull request and skips the window.
  requested = requested.trim();
  if (requested !== '') {
    const prNumber = Number(requested);
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      core.setFailed(`Requested pull request number "${requested}" is not a positive integer.`);
      return;
    }
    await reconcile(prNumber, anyReviewAge);
    return;
  }

  // A scheduled pass looks at pull requests updated inside the window.
  // The listing is newest first, so the first page that reaches past the
  // window ends it. A failure on one pull request is reported at the end
  // so it does not stop the others.
  const cutoff = now() - catchUpWindowMs;
  const failed = [];
  for await (const page of github.paginate.iterator(github.rest.pulls.list, {
    owner, repo, state: 'open', sort: 'updated', direction: 'desc', per_page: 100,
  })) {
    const recent = page.data.filter(pr => Date.parse(pr.updated_at) >= cutoff);
    for (const pr of recent) {
      try {
        await reconcile(pr.number, cutoff);
      } catch (e) {
        core.warning(`Could not reconcile PR #${pr.number}, ${e.message}`);
        failed.push(pr.number);
      }
    }
    if (recent.length < page.data.length) {
      break;
    }
  }
  if (failed.length > 0) {
    core.setFailed(`Could not reconcile ${failed.length} pull request(s).`);
  }
};
