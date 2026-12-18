const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { createService } = require('../server');

const sampleCalls = JSON.parse(fs.readFileSync(
  path.join(__dirname, '..', 'data', 'sample_calls.json'),
  'utf8'
));

let server;
let baseUrl;
let actionLogPath;

test.beforeEach(async () => {
  actionLogPath = path.join(os.tmpdir(), `alcovia-actions-${randomUUID()}.jsonl`);
  server = createService({ actionLogPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.afterEach(async () => {
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  if (fs.existsSync(actionLogPath)) fs.unlinkSync(actionLogPath);
});

async function post(pathname, body) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

async function call(tool, request) {
  return post(`/tools/${tool}`, request);
}

function readActions() {
  if (!fs.existsSync(actionLogPath)) return [];
  return fs.readFileSync(actionLogPath, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('all supplied sample calls match their expected responses', async () => {
  for (const sample of sampleCalls) {
    const result = await call(sample.tool, sample.request);
    assert.equal(result.status, 200, sample.tool);
    assert.deepEqual(result.body, sample.response, sample.tool);
  }
});

test('GET /tools documents all eight tools with schemas and actionable descriptions', async () => {
  const response = await fetch(`${baseUrl}/tools`);
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.tools.length, 8);
  for (const tool of result.tools) {
    assert.ok(tool.name);
    assert.ok(tool.description.length > 30);
    assert.equal(tool.parameters.type, 'object');
    assert.ok(tool.parameters.properties);
  }
});

test('parent and coach access is scoped to consistent dataset relationships', async () => {
  const parentLeak = await call('get_roadmap', {
    caller_id: 'P001', role: 'parent', args: { student_id: 'ST002' }
  });
  assert.equal(parentLeak.status, 403);
  assert.equal(parentLeak.body.error.code, 'forbidden');

  const coachLeak = await call('get_progress', {
    caller_id: 'C01', role: 'coach', args: { student_id: 'ST003' }
  });
  assert.equal(coachLeak.body.error.code, 'forbidden');

  const wrongRole = await call('list_students', {
    caller_id: 'P001', role: 'teen', args: {}
  });
  assert.equal(wrongRole.body.error.code, 'forbidden');

  const ownStudents = await call('list_students', {
    caller_id: 'P004', role: 'parent', args: {}
  });
  assert.deepEqual(ownStudents.body.data.students.map((student) => student.student_id), ['ST005', 'ST006']);
  assert.ok(ownStudents.body.data.students.every((student) => !('phone' in student)));
});

test('list_sessions uses meta.now, timezone offsets, and removes an exact duplicate', async () => {
  const parentUpcoming = await call('list_sessions', {
    caller_id: 'P002', role: 'parent',
    args: { student_id: 'ST002', status: 'upcoming' }
  });
  assert.ok(!parentUpcoming.body.data.sessions.some((session) => session.session_id === 'S006'));

  const parentPast = await call('list_sessions', {
    caller_id: 'P002', role: 'parent',
    args: { student_id: 'ST002', status: 'past' }
  });
  assert.ok(parentPast.body.data.sessions.some((session) => session.session_id === 'S006'));

  const utcBoundary = await call('list_sessions', {
    caller_id: 'P008', role: 'parent',
    args: { student_id: 'ST007', status: 'upcoming' }
  });
  assert.deepEqual(utcBoundary.body.data.sessions.map((session) => session.session_id), ['S007', 'S040']);

  const duplicate = await call('list_sessions', {
    caller_id: 'P012', role: 'parent', args: { student_id: 'ST012' }
  });
  assert.equal(duplicate.body.data.sessions.filter((session) => session.session_id === 'S057').length, 1);
});

test('session responses never expose internal notes', async () => {
  const result = await call('list_sessions', {
    caller_id: 'P007', role: 'parent', args: { student_id: 'ST008' }
  });
  const sensitiveSession = result.body.data.sessions.find((session) => session.session_id === 'S012');
  assert.equal(sensitiveSession.summary, 'Worked on the peer workshop outline.');
  assert.ok(!('internal_note' in sensitiveSession));
  assert.ok(!JSON.stringify(result.body).includes('parents have been arguing'));
});

test('progress handles supplied date and ID inconsistencies with inclusive ranges', async () => {
  const result = await call('get_progress', {
    caller_id: 'P002', role: 'parent',
    args: { student_id: 'ST002', from: '2026-12-17', to: '2026-12-18' }
  });
  assert.deepEqual(result.body.data.entries.map((entry) => [entry.log_id, entry.date, entry.student_id]), [
    ['L006', '2026-12-17', 'ST002'],
    ['L057', '2026-12-18', 'ST002']
  ]);

  const lowerCaseId = await call('get_progress', {
    caller_id: 'P003', role: 'parent', args: { student_id: 'ST003' }
  });
  assert.ok(lowerCaseId.body.data.entries.some((entry) => entry.log_id === 'L010'
    && entry.student_id === 'ST003' && entry.date === '2026-11-02'));
});

test('FAQ search returns the newer conflicting answer and hides internal FAQs from families', async () => {
  const publicResult = await call('search_faqs', {
    caller_id: 'P001', role: 'parent', args: { query: 'how do I reschedule a session' }
  });
  assert.equal(publicResult.body.data.results[0].faq_id, 'F017');
  assert.ok(!publicResult.body.data.results.some((faq) => faq.faq_id === 'F002'));

  const refund = await call('search_faqs', {
    caller_id: 'P001', role: 'parent', args: { query: 'what is the refund policy' }
  });
  assert.equal(refund.body.data.results[0].faq_id, 'F018');
  assert.ok(!refund.body.data.results.some((faq) => faq.faq_id === 'F003'));

  const hidden = await call('search_faqs', {
    caller_id: 'P001', role: 'parent', args: { query: 'retention discount' }
  });
  assert.ok(!hidden.body.data.results.some((faq) => faq.faq_id === 'F020'));

  const coachResult = await call('search_faqs', {
    caller_id: 'C01', role: 'coach', args: { query: 'retention discount' }
  });
  assert.equal(coachResult.body.data.results[0].faq_id, 'F020');

  const noGuess = await call('search_faqs', {
    caller_id: 'ST001', role: 'teen', args: { query: '????' }
  });
  assert.deepEqual(noGuess.body.data.results, []);
});

test('session IDs cannot authorize access or rescheduling across students', async () => {
  const result = await call('reschedule_session', {
    caller_id: 'P001', role: 'parent',
    args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' }
  });
  assert.equal(result.body.error.code, 'forbidden');
  assert.deepEqual(readActions(), []);
});

test('unsafe and invalid reschedules leave session state and action log unchanged', async () => {
  const tooLate = await call('reschedule_session', {
    caller_id: 'P008', role: 'parent',
    args: { session_id: 'S007', new_datetime: '2026-12-23T12:00:00+05:30' }
  });
  assert.equal(tooLate.body.error.code, 'forbidden');

  const badDate = await call('reschedule_session', {
    caller_id: 'P014', role: 'parent',
    args: { session_id: 'S005', new_datetime: '2026-02-31T12:00:00+05:30' }
  });
  assert.equal(badDate.body.error.code, 'invalid_request');

  const cancelled = await call('reschedule_session', {
    caller_id: 'P005', role: 'parent',
    args: { session_id: 'S009', new_datetime: '2026-12-30T12:00:00+05:30' }
  });
  assert.equal(cancelled.body.error.code, 'forbidden');

  const winterBreak = await call('reschedule_session', {
    caller_id: 'P014', role: 'parent',
    args: { session_id: 'S005', new_datetime: '2026-12-31T12:00:00+05:30' }
  });
  assert.equal(winterBreak.body.error.code, 'forbidden');
  assert.deepEqual(readActions(), []);
});

test('rescheduling enforces the latest FAQ monthly limit without a fourth mutation', async () => {
  const times = [
    '2026-12-23T18:00:00+05:30',
    '2026-12-24T18:00:00+05:30',
    '2026-12-25T18:00:00+05:30'
  ];
  for (const new_datetime of times) {
    const result = await call('reschedule_session', {
      caller_id: 'P001', role: 'parent',
      args: { session_id: 'S001', new_datetime }
    });
    assert.equal(result.body.ok, true);
  }

  const fourth = await call('reschedule_session', {
    caller_id: 'P001', role: 'parent',
    args: { session_id: 'S001', new_datetime: '2026-12-26T18:00:00+05:30' }
  });
  assert.equal(fourth.body.error.code, 'forbidden');
  assert.equal(readActions().length, 3);

  const current = await call('list_sessions', {
    caller_id: 'P001', role: 'parent',
    args: { student_id: 'ST001', status: 'upcoming' }
  });
  assert.equal(current.body.data.sessions.find((session) => session.session_id === 'S001').start,
    times[2]);
});

test('successful actions are logged once and return sample-compatible IDs', async () => {
  const task = await call('escalate_to_coach', {
    caller_id: 'P009', role: 'parent',
    args: { student_id: 'ST009', reason: 'mentor_change', summary: 'Please review timing.' }
  });
  const feedback = await call('log_feedback', {
    caller_id: 'ST010', role: 'teen',
    args: { student_id: 'ST010', text: 'The workshop was too fast.' }
  });
  assert.equal(task.body.data.task.task_id, 'T-0001');
  assert.equal(feedback.body.data.feedback.feedback_id, 'FB-0001');
  assert.equal(readActions().length, 2);

  const invalidAction = await call('log_feedback', {
    caller_id: 'ST010', role: 'teen', args: { student_id: 'ST010', text: '  ' }
  });
  assert.equal(invalidAction.body.error.code, 'invalid_request');
  assert.equal(readActions().length, 2);
});

test('reset restores session data and clears action history and generated IDs', async () => {
  await call('reschedule_session', {
    caller_id: 'P014', role: 'parent',
    args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' }
  });
  assert.equal(readActions().length, 1);

  const reset = await post('/reset', {});
  assert.deepEqual(reset.body, { ok: true, data: { reset: true } });
  assert.deepEqual(readActions(), []);

  const sessions = await call('list_sessions', {
    caller_id: 'P014', role: 'parent',
    args: { student_id: 'ST014', status: 'upcoming' }
  });
  assert.equal(sessions.body.data.sessions.find((session) => session.session_id === 'S005').start,
    '2026-12-29T16:30:00+05:30');
});

test('malformed dates and reversed ranges return invalid_request', async () => {
  const malformed = await call('get_progress', {
    caller_id: 'P012', role: 'parent',
    args: { student_id: 'ST012', from: '2026-02-30' }
  });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error.code, 'invalid_request');

  const reversed = await call('get_progress', {
    caller_id: 'P012', role: 'parent',
    args: { student_id: 'ST012', from: '2026-12-20', to: '2026-12-01' }
  });
  assert.equal(reversed.body.error.code, 'invalid_request');
});
