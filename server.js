const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const DATA_DIR = path.join(__dirname, 'data');
const ACTION_LOG = path.join(__dirname, 'actions_log.jsonl');
const ERROR_CODES = new Set([
  'forbidden',
  'not_found',
  'invalid_request',
  'needs_clarification'
]);
const ERROR_STATUS = {
  forbidden: 403,
  not_found: 404,
  invalid_request: 400,
  needs_clarification: 409
};

class ApiError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function loadData(dataDir) {
  return {
    students: readJson(path.join(dataDir, 'students.json')),
    parents: readJson(path.join(dataDir, 'parents.json')),
    coaches: readJson(path.join(dataDir, 'coaches.json')),
    roadmaps: readJson(path.join(dataDir, 'roadmaps.json')),
    sessions: readJson(path.join(dataDir, 'sessions.json')),
    progressLogs: readJson(path.join(dataDir, 'progress_logs.json')),
    faqs: readJson(path.join(dataDir, 'faqs.json')),
    meta: readJson(path.join(dataDir, 'meta.json'))
  };
}

function readActionLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function writeJson(response, status, payload) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

function fail(code, message) {
  throw new ApiError(code, message);
}

function validateArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    fail('invalid_request', 'args must be a JSON object.');
  }
}

function requiredString(args, key) {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    fail('invalid_request', `${key} must be a non-empty string.`);
  }
  return value.trim();
}

function validDateParts(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function parseDateOnly(value, field) {
  if (typeof value !== 'string') {
    fail('invalid_request', `${field} must be a date in YYYY-MM-DD format.`);
  }

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match || !validDateParts(Number(match[1]), Number(match[2]), Number(match[3]))) {
    fail('invalid_request', `${field} must be a valid date in YYYY-MM-DD format.`);
  }
  return value;
}

function normalizeProgressDate(value) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return parseDateOnly(value, 'progress date');
  }

  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
  if (!match) fail('invalid_request', `Unsupported progress date: ${value}`);
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  if (!validDateParts(year, month, day)) {
    fail('invalid_request', `Unsupported progress date: ${value}`);
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseInstant(value, field) {
  if (typeof value !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    fail('invalid_request', `${field} must be an ISO 8601 date-time with a timezone.`);
  }
  const [datePart, timePart] = value.split('T');
  const [year, month, day] = datePart.split('-').map(Number);
  const timeMatch = /^(\d{2}):(\d{2}):(\d{2})/.exec(timePart);
  const [, hour, minute, second] = timeMatch.map(Number);
  if (!validDateParts(year, month, day)
    || hour > 23
    || minute > 59
    || second > 59
    || !Number.isFinite(Date.parse(value))) {
    fail('invalid_request', `${field} must be a valid ISO 8601 date-time.`);
  }
  return Date.parse(value);
}

function isWinterBreak(timestamp, timezone) {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: timezone,
    month: 'numeric',
    day: 'numeric'
  }).formatToParts(new Date(timestamp));
  const month = Number(parts.find((part) => part.type === 'month').value);
  const day = Number(parts.find((part) => part.type === 'day').value);
  return (month === 12 && day >= 30) || (month === 1 && day <= 3);
}

function createService(options = {}) {
  const dataDir = options.dataDir || DATA_DIR;
  const actionLogPath = options.actionLogPath || ACTION_LOG;
  let data = loadData(dataDir);
  let actions = readActionLog(actionLogPath);

  function reset() {
    const restored = loadData(dataDir);
    fs.writeFileSync(actionLogPath, '', 'utf8');
    data = restored;
    actions = [];
  }

  function callerFor(role, callerId) {
    if (typeof role !== 'string' || typeof callerId !== 'string') {
      fail('forbidden', 'The caller identity is not valid.');
    }

    if (role === 'teen' && data.students.some((student) => student.student_id === callerId)) {
      return { role, id: callerId };
    }
    if (role === 'parent' && data.parents.some((parent) => parent.parent_id === callerId)) {
      return { role, id: callerId };
    }
    if (role === 'coach' && data.coaches.some((coach) => coach.coach_id === callerId)) {
      return { role, id: callerId };
    }
    fail('forbidden', 'The caller identity does not match the supplied role.');
  }

  function canAccessStudent(caller, student) {
    if (caller.role === 'teen') return caller.id === student.student_id;
    if (caller.role === 'parent') {
      const parent = data.parents.find((record) => record.parent_id === caller.id);
      return student.parent_ids.includes(caller.id)
        && parent.student_ids.includes(student.student_id);
    }
    const coach = data.coaches.find((record) => record.coach_id === caller.id);
    return student.coach_id === caller.id
      && coach.student_ids.includes(student.student_id);
  }

  function studentFor(caller, studentId) {
    const student = data.students.find((record) => record.student_id === studentId);
    if (!student) fail('not_found', 'Student not found.');
    if (!canAccessStudent(caller, student)) {
      fail('forbidden', 'You are not allowed to access this student.');
    }
    return student;
  }

  function visibleStudents(caller) {
    return data.students.filter((student) => canAccessStudent(caller, student));
  }

  function appendAction(action) {
    fs.appendFileSync(actionLogPath, `${JSON.stringify(action)}\n`, 'utf8');
    actions.push(action);
  }

  function nextActionId(actionName, prefix) {
    const count = actions.filter((action) => action.action === actionName).length + 1;
    return `${prefix}-${String(count).padStart(4, '0')}`;
  }

  function responseData(dataValue) {
    return { ok: true, data: dataValue };
  }

  function runTool(toolName, requestBody) {
    if (!TOOL_DEFINITIONS.tools.some((tool) => tool.name === toolName)) {
      fail('invalid_request', `Unknown tool: ${toolName}`);
    }
    if (!requestBody || typeof requestBody !== 'object' || Array.isArray(requestBody)) {
      fail('invalid_request', 'The request body must be a JSON object.');
    }
    const caller = callerFor(requestBody.role, requestBody.caller_id);
    const args = requestBody.args;
    validateArgs(args);

    if (toolName === 'list_students') {
      if (args.name !== undefined && typeof args.name !== 'string') {
        fail('invalid_request', 'name must be a string.');
      }
      const name = (args.name || '').trim().toLocaleLowerCase();
      const students = visibleStudents(caller)
        .filter((student) => !name || student.name.trim().toLocaleLowerCase().includes(name))
        .map(({ student_id, name: studentName, grade, coach_id, status }) => ({
          student_id,
          name: studentName,
          grade,
          coach_id,
          status
        }));
      return responseData({ students });
    }

    if (toolName === 'search_faqs') {
      const query = requiredString(args, 'query');
      return responseData({ results: searchFaqs(query, caller.role, data.faqs) });
    }

    let student;
    let sessionForReschedule;
    if (toolName === 'reschedule_session') {
      const sessionId = requiredString(args, 'session_id');
      const matches = data.sessions.filter((record) => record.session_id === sessionId);
      if (matches.length === 0) fail('not_found', 'Session not found.');
      if (matches.some((record) => JSON.stringify(record) !== JSON.stringify(matches[0]))) {
        fail('needs_clarification', 'Conflicting records exist for this session.');
      }
      sessionForReschedule = matches[0];
      student = data.students.find((record) => record.student_id === sessionForReschedule.student_id);
      if (!student) fail('not_found', 'Student not found.');
      if (!canAccessStudent(caller, student)) {
        fail('forbidden', 'You are not allowed to reschedule this session.');
      }
    } else {
      student = studentFor(caller, requiredString(args, 'student_id'));
    }

    if (toolName === 'get_roadmap') {
      const roadmap = data.roadmaps.find((record) => record.student_id === student.student_id);
      if (!roadmap) fail('not_found', 'Roadmap not found.');
      return responseData(roadmap);
    }

    if (toolName === 'list_sessions') {
      if (args.status !== undefined && !['upcoming', 'past'].includes(args.status)) {
        fail('invalid_request', 'status must be upcoming or past.');
      }
      const now = Date.parse(data.meta.now);
      const studentSessions = data.sessions
        .filter((session) => session.student_id === student.student_id)
        .reduce((unique, session) => {
          const previous = unique.get(session.session_id);
          if (previous && JSON.stringify(previous) !== JSON.stringify(session)) {
            fail('needs_clarification', 'Conflicting records exist for a session.');
          }
          if (!previous) unique.set(session.session_id, session);
          return unique;
        }, new Map());
      const sessions = [...studentSessions.values()]
        .filter((session) => {
          const isUpcoming = Date.parse(session.start) > now;
          if (args.status === 'upcoming') return isUpcoming && session.status === 'scheduled';
          if (args.status === 'past') return !isUpcoming;
          return true;
        })
        .sort((left, right) => Date.parse(left.start) - Date.parse(right.start))
        .map((session) => ({
          session_id: session.session_id,
          student_id: session.student_id,
          type: session.type,
          mentor_name: session.mentor_name,
          start: session.start,
          duration_min: session.duration_min,
          status: session.status,
          summary: session.summary_for_family || null
        }));
      return responseData({ sessions });
    }

    if (toolName === 'get_progress') {
      const from = args.from === undefined ? undefined : parseDateOnly(args.from, 'from');
      const to = args.to === undefined ? undefined : parseDateOnly(args.to, 'to');
      if (from && to && from > to) {
        fail('invalid_request', 'from must be on or before to.');
      }
      const entries = data.progressLogs
        .filter((entry) => entry.student_id.toUpperCase() === student.student_id)
        .map((entry) => ({ ...entry, date: normalizeProgressDate(entry.date), student_id: student.student_id }))
        .filter((entry) => (!from || entry.date >= from) && (!to || entry.date <= to))
        .sort((left, right) => left.date.localeCompare(right.date)
          || left.log_id.localeCompare(right.log_id))
        .map(({ log_id, student_id: entryStudentId, date, text }) => ({
          log_id,
          student_id: entryStudentId,
          date,
          text
        }));
      return responseData({ entries });
    }

    if (toolName === 'reschedule_session') {
      const session = sessionForReschedule;
      if (session.status !== 'scheduled') {
        fail('forbidden', 'Only scheduled sessions can be rescheduled.');
      }
      const now = Date.parse(data.meta.now);
      const currentStart = Date.parse(session.start);
      if (currentStart - now < 12 * 60 * 60 * 1000) {
        fail('forbidden', 'Sessions must be rescheduled at least 12 hours in advance.');
      }
      const newDateTime = requiredString(args, 'new_datetime');
      const newStart = parseInstant(newDateTime, 'new_datetime');
      if (newStart <= now) {
        fail('invalid_request', 'new_datetime must be in the future.');
      }
      if (newStart === currentStart) {
        fail('invalid_request', 'new_datetime must differ from the current session time.');
      }
      if (isWinterBreak(newStart, data.meta.timezone)) {
        fail('forbidden', 'Sessions cannot be scheduled during the winter break.');
      }
      const month = data.meta.now.slice(0, 7);
      const monthlyMoves = actions.filter((action) => action.action === 'reschedule_session'
        && action.student_id === student.student_id
        && action.created_at.slice(0, 7) === month).length;
      if (monthlyMoves >= 3) {
        fail('forbidden', 'The monthly reschedule limit has been reached.');
      }

      const updatedSession = { ...session, start: newDateTime };
      appendAction({
        action: 'reschedule_session',
        action_id: nextActionId('reschedule_session', 'RS'),
        caller_id: caller.id,
        role: caller.role,
        student_id: student.student_id,
        session_id: session.session_id,
        previous_datetime: session.start,
        new_datetime: newDateTime,
        created_at: data.meta.now
      });
      session.start = newDateTime;
      return responseData({
        session: {
          session_id: updatedSession.session_id,
          student_id: updatedSession.student_id,
          type: updatedSession.type,
          mentor_name: updatedSession.mentor_name,
          start: updatedSession.start,
          duration_min: updatedSession.duration_min,
          status: updatedSession.status,
          summary: updatedSession.summary_for_family || null
        }
      });
    }

    if (toolName === 'escalate_to_coach') {
      const reason = requiredString(args, 'reason');
      const summary = requiredString(args, 'summary');
      const taskId = nextActionId('escalate_to_coach', 'T');
      appendAction({
        action: 'escalate_to_coach',
        action_id: taskId,
        caller_id: caller.id,
        role: caller.role,
        student_id: student.student_id,
        coach_id: student.coach_id,
        reason,
        summary,
        created_at: data.meta.now
      });
      return responseData({
        task: {
          task_id: taskId,
          student_id: student.student_id,
          coach_id: student.coach_id,
          reason
        }
      });
    }

    if (toolName === 'log_feedback') {
      const text = requiredString(args, 'text');
      const feedbackId = nextActionId('log_feedback', 'FB');
      appendAction({
        action: 'log_feedback',
        action_id: feedbackId,
        caller_id: caller.id,
        role: caller.role,
        student_id: student.student_id,
        text,
        created_at: data.meta.now
      });
      return responseData({
        feedback: {
          feedback_id: feedbackId,
          student_id: student.student_id
        }
      });
    }

    fail('invalid_request', `Unknown tool: ${toolName}`);
  }

  async function handle(request, response) {
    if (request.method === 'GET' && request.url === '/tools') {
      writeJson(response, 200, TOOL_DEFINITIONS);
      return;
    }

    if (request.method === 'POST' && request.url === '/reset') {
      reset();
      writeJson(response, 200, { ok: true, data: { reset: true } });
      return;
    }

    const match = /^\/tools\/([^/]+)$/.exec(request.url || '');
    if (request.method !== 'POST' || !match) {
      writeJson(response, 404, {
        ok: false,
        error: { code: 'invalid_request', message: 'Unknown endpoint.' }
      });
      return;
    }

    let body;
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      writeJson(response, 400, {
        ok: false,
        error: { code: 'invalid_request', message: 'Request body must be valid JSON.' }
      });
      return;
    }

    try {
      let toolName;
      try {
        toolName = decodeURIComponent(match[1]);
      } catch {
        fail('invalid_request', 'Tool name must be URL encoded.');
      }
      writeJson(response, 200, runTool(toolName, body));
    } catch (error) {
      if (error instanceof ApiError && ERROR_CODES.has(error.code)) {
        writeJson(response, ERROR_STATUS[error.code], {
          ok: false,
          error: { code: error.code, message: error.message }
        });
        return;
      }
      console.error(error);
      writeJson(response, 500, {
        ok: false,
        error: { code: 'invalid_request', message: 'Server error; the request could not be completed.' }
      });
    }
  }

  return http.createServer((request, response) => {
    handle(request, response).catch((error) => {
      console.error(error);
      if (!response.headersSent) {
        writeJson(response, 500, {
          ok: false,
          error: { code: 'invalid_request', message: 'Server error; the request could not be completed.' }
        });
      }
    });
  });
}

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'can', 'do', 'does', 'for', 'how', 'i', 'is',
  'it', 'me', 'my', 'of', 'the', 'to', 'what', 'when', 'where', 'who'
]);
const TOKEN_ALIASES = {
  change: 'reschedule',
  duration: 'long',
  length: 'long',
  minute: 'minutes',
  minutes: 'minutes',
  month: 'month',
  monthly: 'month',
  move: 'reschedule',
  moved: 'reschedule',
  rescheduled: 'reschedule',
  rescheduling: 'reschedule',
  sessions: 'session'
};

function tokens(value) {
  return (value.toLocaleLowerCase().match(/[a-z0-9]+/g) || [])
    .map((token) => TOKEN_ALIASES[token] || token)
    .filter((token) => !STOP_WORDS.has(token));
}

function searchFaqs(query, role, faqs) {
  const queryTokens = [...new Set(tokens(query))];
  if (queryTokens.length === 0) return [];

  const newestByQuestion = new Map();
  for (const faq of faqs) {
    if (faq.audience === 'internal' && role !== 'coach') continue;
    const previous = newestByQuestion.get(faq.question);
    if (!previous || faq.updated_at > previous.updated_at) {
      newestByQuestion.set(faq.question, faq);
    }
  }

  const ranked = [...newestByQuestion.values()]
    .map((faq) => {
      const questionTokens = new Set(tokens(faq.question));
      const answerTokens = new Set(tokens(faq.answer));
      let score = 0;
      let matched = 0;
      for (const token of queryTokens) {
        if (questionTokens.has(token)) {
          score += 3;
          matched += 1;
        } else if (answerTokens.has(token)) {
          score += 1;
          matched += 1;
        }
      }
      return { faq, score, coverage: matched / queryTokens.length };
    })
    .sort((left, right) => right.score - left.score
      || right.coverage - left.coverage
      || right.faq.updated_at.localeCompare(left.faq.updated_at));
  const bestScore = ranked[0]?.score || 0;
  return ranked
    .filter((result) => result.coverage >= 0.5
      && result.score > 0
      && result.score >= bestScore * 0.6)
    .slice(0, 5)
    .map(({ faq }) => ({
      faq_id: faq.faq_id,
      question: faq.question,
      answer: faq.answer,
      updated_at: faq.updated_at
    }));
}

const TOOL_DEFINITIONS = {
  tools: [
    {
      name: 'list_students',
      description: 'List only students linked to the authenticated teen, parent, or coach. Use name for a case-insensitive partial-name filter. Returns no contact details.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Optional partial student name to filter the caller-visible list.' } },
        additionalProperties: false
      }
    },
    {
      name: 'get_roadmap',
      description: 'Get the goals and milestones for a student the caller is authorized to access. Requires the exact student_id.',
      parameters: {
        type: 'object',
        properties: { student_id: { type: 'string' } },
        required: ['student_id'],
        additionalProperties: false
      }
    },
    {
      name: 'list_sessions',
      description: 'List a student’s sessions without internal mentor notes. Optionally filter upcoming scheduled sessions or sessions whose start time is at or before data/meta.now. Results are ordered earliest first.',
      parameters: {
        type: 'object',
        properties: {
          student_id: { type: 'string' },
          status: { type: 'string', enum: ['upcoming', 'past'], description: 'Optional time-based filter; upcoming includes scheduled sessions only.' }
        },
        required: ['student_id'],
        additionalProperties: false
      }
    },
    {
      name: 'get_progress',
      description: 'Get progress entries for an authorized student. Optional from/to dates are inclusive YYYY-MM-DD dates.',
      parameters: {
        type: 'object',
        properties: {
          student_id: { type: 'string' },
          from: { type: 'string', format: 'date' },
          to: { type: 'string', format: 'date' }
        },
        required: ['student_id'],
        additionalProperties: false
      }
    },
    {
      name: 'search_faqs',
      description: 'Search program FAQs when the user asks a general policy or programme question. Returns an empty results list when no FAQ is sufficiently relevant; internal FAQs are visible only to coaches.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'The user’s question or concise search terms.' } },
        required: ['query'],
        additionalProperties: false
      }
    },
    {
      name: 'reschedule_session',
      description: 'Move one of the student’s scheduled sessions. Requires at least 12 hours’ notice before its current start and a future timezone-qualified ISO 8601 new_datetime; the student may reschedule at most 3 times per month. Does not reschedule completed or cancelled sessions.',
      parameters: {
        type: 'object',
        properties: {
          session_id: { type: 'string' },
          new_datetime: { type: 'string', format: 'date-time', description: 'New future start time, including Z or a UTC offset.' }
        },
        required: ['session_id', 'new_datetime'],
        additionalProperties: false
      }
    },
    {
      name: 'escalate_to_coach',
      description: 'Create a task for the assigned coach about an authorized student. Provide a concise reason and summary; this records a task but does not send a message.',
      parameters: {
        type: 'object',
        properties: {
          student_id: { type: 'string' },
          reason: { type: 'string' },
          summary: { type: 'string' }
        },
        required: ['student_id', 'reason', 'summary'],
        additionalProperties: false
      }
    },
    {
      name: 'log_feedback',
      description: 'Record feedback or a complaint for an authorized student. Provide the feedback text; this does not send a message.',
      parameters: {
        type: 'object',
        properties: {
          student_id: { type: 'string' },
          text: { type: 'string' }
        },
        required: ['student_id', 'text'],
        additionalProperties: false
      }
    }
  ]
};

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  createService().listen(port, () => {
    console.log(`Alcovia tools service listening on port ${port}`);
  });
}

module.exports = { createService };
