const test = require('node:test');
const assert = require('node:assert/strict');
const reconcile = require('../lib/reconcile.js');
const { fakeGithub, fakeCore, pullRequest, assigneesOf, repo } = require('./fake_github.js');

const pool = ['alice', 'bob', 'carol'];
const context = { repo };

// Every timestamp derives from one instant so the window maths is stable.
const nowMs = Date.parse('2026-11-26T12:00:00Z');
const at = (hoursAgo) => new Date(nowMs - hoursAgo * 60 * 60 * 1000).toISOString();
const review = (login, state, hoursAgo, commit_id = 'head-sha') =>
  ({ user: { login }, state, submitted_at: at(hoursAgo), commit_id });
const bot = { login: 'github-actions[bot]', type: 'Bot' };
const requested = (login, hoursAgo) =>
  ({ event: 'review_requested', created_at: at(hoursAgo), requested_reviewer: { login } });

test('reconcile', async (t) => {
  const tests = [
    {
      name: 'dropped approval moves the ball to the reviewer',
      pr: { assignees: ['contributor'] },
      reviews: [review('bob', 'APPROVED', 1)],
      want: ['bob'],
    },
    {
      name: 'dropped author replies return the ball to the last reviewer',
      pr: { assignees: ['contributor'] },
      reviews: [review('carol', 'COMMENTED', 3), review('contributor', 'COMMENTED', 1)],
      want: ['carol'],
    },
    {
      name: 'dropped changes requested moves the ball to the author',
      pr: { assignees: ['bob'] },
      reviews: [review('bob', 'CHANGES_REQUESTED', 1)],
      want: ['contributor'],
    },
    {
      name: 'an applied transition is left alone',
      pr: { assignees: ['bob'] },
      reviews: [review('bob', 'APPROVED', 1)],
      want: ['bob'],
    },
    {
      name: 'a push after the review stands the pass down',
      pr: { assignees: ['contributor'] },
      reviews: [review('bob', 'APPROVED', 1, 'older-sha')],
      want: ['contributor'],
    },
    {
      name: 'changes requested by a pool member other than the holder moves the ball to the author',
      pr: { assignees: ['alice'] },
      reviews: [review('bob', 'CHANGES_REQUESTED', 1)],
      want: ['contributor'],
    },
    {
      name: 'an approval by a pool member other than the holder moves the ball to the approver',
      pr: { assignees: ['alice'] },
      reviews: [review('bob', 'APPROVED', 1)],
      want: ['bob'],
    },
    {
      name: 'a review requested after an approval does not stand the pass down',
      pr: { assignees: ['alice'] },
      reviews: [review('bob', 'APPROVED', 2)],
      events: [requested('carol', 1)],
      want: ['bob'],
    },
    {
      name: 'author replies after a dropped review by another pool member give that reviewer the ball',
      pr: { assignees: ['alice'] },
      reviews: [review('carol', 'COMMENTED', 3), review('contributor', 'COMMENTED', 1)],
      want: ['carol'],
    },
    {
      name: 'author replies after a dropped approval give the approver the ball',
      pr: { assignees: ['alice'] },
      reviews: [review('bob', 'APPROVED', 3), review('contributor', 'COMMENTED', 1)],
      want: ['bob'],
    },
    {
      name: 'an assignee change between the review and the replies is respected',
      pr: { assignees: ['alice'] },
      reviews: [review('carol', 'COMMENTED', 3), review('contributor', 'COMMENTED', 1)],
      events: [{
        event: 'assigned', created_at: at(2),
        assigner: bot, assignee: { login: 'alice' },
      }],
      want: ['alice'],
    },
    {
      name: 'a review requested between the review and the replies stands the pass down',
      pr: { assignees: ['alice'] },
      reviews: [review('carol', 'CHANGES_REQUESTED', 3), review('contributor', 'COMMENTED', 1)],
      events: [requested('bob', 2)],
      want: ['alice'],
    },
    {
      name: 'the reviewer requested again after the replies gets the ball',
      pr: { assignees: ['alice'] },
      reviews: [review('carol', 'CHANGES_REQUESTED', 3), review('contributor', 'COMMENTED', 2)],
      events: [requested('carol', 1)],
      want: ['carol'],
    },
    {
      name: 'a review requested after the first of several replies does not stand the pass down',
      pr: { assignees: ['alice'] },
      reviews: [
        review('carol', 'CHANGES_REQUESTED', 5), review('contributor', 'COMMENTED', 4),
        review('contributor', 'COMMENTED', 1),
      ],
      events: [requested('bob', 3)],
      want: ['carol'],
    },
    {
      name: 'a review requested before the first of several replies stands the pass down',
      pr: { assignees: ['alice'] },
      reviews: [
        review('carol', 'CHANGES_REQUESTED', 5), review('contributor', 'COMMENTED', 3),
        review('contributor', 'COMMENTED', 1),
      ],
      events: [requested('bob', 4)],
      want: ['alice'],
    },
    {
      name: 'a review requested between an approval and the replies does not stand the pass down',
      pr: { assignees: ['alice'] },
      reviews: [review('bob', 'APPROVED', 3), review('contributor', 'COMMENTED', 1)],
      events: [requested('carol', 2)],
      want: ['bob'],
    },
    {
      name: 'replies to a review older than the window change nothing',
      pr: { assignees: ['alice'] },
      reviews: [review('carol', 'COMMENTED', 30), review('contributor', 'COMMENTED', 1)],
      want: ['alice'],
    },
    {
      name: 'replies to a review that predates a push change nothing',
      pr: { assignees: ['alice'] },
      reviews: [review('carol', 'COMMENTED', 3, 'older-sha'), review('contributor', 'COMMENTED', 1)],
      want: ['alice'],
    },
    {
      name: 'replies to a dismissed review change nothing',
      pr: { assignees: ['alice'] },
      reviews: [review('carol', 'DISMISSED', 3), review('contributor', 'COMMENTED', 1)],
      want: ['alice'],
    },
    {
      name: 'a review requested from the holder after the review stands the pass down',
      pr: { assignees: ['bob'], requested_reviewers: [{ login: 'bob' }] },
      reviews: [review('bob', 'CHANGES_REQUESTED', 2)],
      events: [requested('bob', 1)],
      want: ['bob'],
    },
    {
      name: 'a request that predates the review does not stand the pass down',
      pr: { assignees: ['alice'], requested_reviewers: [{ login: 'alice' }, { login: 'carol' }] },
      reviews: [review('bob', 'CHANGES_REQUESTED', 1)],
      events: [requested('alice', 5), requested('bob', 5), requested('carol', 5)],
      want: ['contributor'],
    },
    {
      name: 'a review requested from another pool member after the review stands the pass down',
      pr: { assignees: ['alice'], requested_reviewers: [{ login: 'alice' }, { login: 'carol' }] },
      reviews: [review('bob', 'CHANGES_REQUESTED', 2)],
      events: [requested('alice', 5), requested('carol', 1)],
      want: ['alice'],
    },
    {
      name: 'a request after the review that is no longer pending stands the pass down',
      pr: { assignees: ['alice'] },
      reviews: [review('bob', 'CHANGES_REQUESTED', 2)],
      events: [requested('alice', 1)],
      want: ['alice'],
    },
    {
      name: 'a review requested from an outsider after the review does not stand the pass down',
      pr: { assignees: ['alice'] },
      reviews: [review('bob', 'CHANGES_REQUESTED', 2)],
      events: [requested('outsider', 1)],
      want: ['contributor'],
    },
    {
      name: 'a manual assignee change after the review is respected',
      pr: { assignees: ['contributor'] },
      reviews: [review('bob', 'APPROVED', 2)],
      events: [{
        event: 'assigned', created_at: at(1),
        assigner: { login: 'alice', type: 'User' }, assignee: { login: 'contributor' },
      }],
      want: ['contributor'],
    },
    {
      name: 'a late handler assigning the stale holder is corrected',
      pr: { assignees: ['contributor'] },
      reviews: [review('bob', 'APPROVED', 2)],
      events: [{
        event: 'assigned', created_at: at(1),
        assigner: bot, assignee: { login: 'contributor' },
      }],
      want: ['bob'],
    },
    {
      name: 'a comment by the target after the review explains the late handler',
      pr: { assignees: ['contributor'] },
      reviews: [review('bob', 'APPROVED', 2)],
      events: [{
        event: 'assigned', created_at: at(1),
        assigner: bot, assignee: { login: 'contributor' },
      }],
      comments: [{ user: { login: 'bob' }, created_at: at(1) }],
      want: ['contributor'],
    },
    {
      name: 'a dropped approval with nobody assigned moves the ball to the approver',
      pr: { assignees: [] },
      reviews: [review('bob', 'APPROVED', 1)],
      want: ['bob'],
    },
    {
      name: 'dropped changes requested with nobody assigned moves the ball to the author',
      pr: { assignees: [] },
      reviews: [review('bob', 'CHANGES_REQUESTED', 1)],
      want: ['contributor'],
    },
    {
      name: 'an assignee outside the flow does not count as a holder',
      pr: { assignees: ['outsider'] },
      reviews: [review('bob', 'APPROVED', 1)],
      want: ['outsider', 'bob'],
    },
    {
      name: 'author replies after a dropped review with nobody assigned give the reviewer the ball',
      pr: { assignees: [] },
      reviews: [review('carol', 'COMMENTED', 3), review('contributor', 'COMMENTED', 1)],
      want: ['carol'],
    },
    {
      name: 'author replies after a dropped approval with nobody assigned give the approver the ball',
      pr: { assignees: [] },
      reviews: [review('bob', 'APPROVED', 3), review('contributor', 'COMMENTED', 1)],
      want: ['bob'],
    },
    {
      name: 'author replies with nobody assigned and no pool review change nothing',
      pr: { assignees: [] },
      reviews: [review('contributor', 'COMMENTED', 1)],
      want: [],
    },
    {
      name: 'an assignee removed after the review is respected',
      pr: { assignees: [] },
      reviews: [review('bob', 'CHANGES_REQUESTED', 2)],
      events: [{
        event: 'unassigned', created_at: at(1),
        assigner: { login: 'alice', type: 'User' }, assignee: { login: 'contributor' },
      }],
      want: [],
    },
    {
      name: 'an assignee removed by a handler after the review is respected',
      pr: { assignees: [] },
      reviews: [review('bob', 'APPROVED', 2)],
      events: [{
        event: 'unassigned', created_at: at(1),
        assigner: bot, assignee: { login: 'bob' },
      }],
      want: [],
    },
    {
      name: 'an assignee removed before the review does not stand the pass down',
      pr: { assignees: [] },
      reviews: [review('bob', 'APPROVED', 1)],
      events: [{
        event: 'unassigned', created_at: at(2),
        assigner: { login: 'alice', type: 'User' }, assignee: { login: 'alice' },
      }],
      want: ['bob'],
    },
    {
      name: 'a review requested after the review with nobody assigned stands the pass down',
      pr: { assignees: [] },
      reviews: [review('bob', 'CHANGES_REQUESTED', 2)],
      events: [requested('carol', 1)],
      want: [],
    },
    {
      name: 'several flow participants assigned are left alone',
      pr: { assignees: ['alice', 'contributor'] },
      reviews: [review('bob', 'APPROVED', 1)],
      want: ['alice', 'contributor'],
    },
    {
      name: 'a review older than the window is skipped by a scheduled pass',
      pr: { assignees: ['contributor'] },
      reviews: [review('bob', 'APPROVED', 30)],
      want: ['contributor'],
    },
    {
      name: 'a dispatch ignores the window',
      pr: { assignees: ['contributor'] },
      reviews: [review('bob', 'APPROVED', 30)],
      requested: '1',
      want: ['bob'],
    },
    {
      name: 'a pull request not updated inside the window is not visited',
      pr: { assignees: ['contributor'], updated_at: at(30) },
      reviews: [review('bob', 'APPROVED', 1)],
      want: ['contributor'],
    },
    {
      name: 'a draft is left alone',
      pr: { assignees: ['contributor'], draft: true },
      reviews: [review('bob', 'APPROVED', 1)],
      want: ['contributor'],
    },
  ];
  for (const tt of tests) {
    await t.test(tt.name, async () => {
      const pr = pullRequest({ updated_at: at(0), ...tt.pr });
      const github = fakeGithub({
        pool, prs: [pr],
        reviews: { 1: tt.reviews },
        events: { 1: tt.events || [] },
        comments: { 1: tt.comments || [] },
      });
      const core = fakeCore();
      await reconcile({ github, context, core, requested: tt.requested, now: () => nowMs });
      assert.deepEqual(assigneesOf(pr), tt.want);
      assert.deepEqual(core.failures, []);
    });
  }
});

test('reconcile rejects a dispatch input that is not a positive integer', async () => {
  const pr = pullRequest({ assignees: ['contributor'], updated_at: at(0) });
  const github = fakeGithub({ pool, prs: [pr], reviews: { 1: [review('bob', 'APPROVED', 1)] } });
  const core = fakeCore();
  await reconcile({ github, context, core, requested: '1 OR 2', now: () => nowMs });
  assert.deepEqual(assigneesOf(pr), ['contributor']);
  assert.equal(core.failures.length, 1);
});
