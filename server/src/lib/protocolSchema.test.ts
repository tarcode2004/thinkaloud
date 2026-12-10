import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONSENT, DEFAULT_INTRO, DEFAULT_MODERATION, emptyProtocol, starterProtocol, type TaskStep } from '@thinkaloud/shared';
import { ProtocolSchema, normalizeProtocol } from './protocolSchema.ts';

test('starter and empty protocols round-trip unchanged', () => {
  for (const p of [starterProtocol('Acme Shop'), emptyProtocol('X')]) {
    assert.deepEqual(normalizeProtocol(p), JSON.parse(JSON.stringify(p)));
  }
});

test('missing fields get defaults', () => {
  const p = normalizeProtocol({});
  assert.equal(p.schemaVersion, 1);
  assert.equal(p.intro, DEFAULT_INTRO);
  assert.deepEqual(p.moderation, DEFAULT_MODERATION);
  assert.deepEqual(p.consent, DEFAULT_CONSENT);
  assert.deepEqual(p.steps, []);
  assert.equal(p.randomizeTasks, false);
  assert.equal(p.estimatedMinutes, 15);
});

test('partial moderation is merged with defaults; bad enum values fall back', () => {
  const p = normalizeProtocol({ moderation: { voice: 'robot', style: 'Think aloud retrospective', language: null, maxProbesPerStep: '3' } });
  assert.equal(p.moderation.voice, DEFAULT_MODERATION.voice);
  assert.equal(p.moderation.style, 'think_aloud_retrospective');
  assert.equal(p.moderation.language, 'en');
  assert.equal(p.moderation.maxProbesPerStep, 3);
  assert.equal(p.moderation.tone, DEFAULT_MODERATION.tone);
});

test('coercion of AI-ish output: nulls, string numbers, enum aliases, object lists', () => {
  const p = normalizeProtocol({
    title: 'T',
    estimatedMinutes: '20',
    steps: [
      {
        type: 'Task',
        title: 'Find a jacket',
        instruction: 'Imagine…',
        successCriteria: 'Product page of a red jacket',
        timeLimitSec: '120',
        startPath: null,
        successRules: [{ type: 'url_matches', pattern: '(' }, { type: 'url_matches', pattern: '^/product/' }, { type: 'nope' }, { type: 'click_matches' }],
        postTaskQuestions: [{ id: 'seq', prompt: 'Extra', kind: 'likert' }],
        askSEQ: 'true',
      },
      { type: 'questionnaire', instrument: 'umux-lite' },
      { type: 'interview', goal: 'g', questions: [{ prompt: 'Why?' }, 'How?'] },
      { type: 'question', question: { prompt: 'Pick', kind: 'multiple choice', options: ['a', 'a', ' b '] } },
    ],
  });
  assert.equal(p.estimatedMinutes, 20);
  const t = p.steps[0] as TaskStep;
  assert.equal(t.id, 'find_a_jacket');
  assert.equal(t.timeLimitSec, 120);
  assert.equal(t.startPath, undefined);
  assert.deepEqual(t.successRules, [{ type: 'url_matches', pattern: '^/product/' }]);
  assert.equal(t.askSEQ, true);
  assert.notEqual(t.postTaskQuestions![0].id, 'seq', 'seq id is reserved when askSEQ');
  assert.deepEqual(t.postTaskQuestions![0].scale, { min: 1, max: 7 });
  assert.equal(p.steps[1].type === 'questionnaire' && p.steps[1].instrument, 'UMUX_LITE');
  assert.deepEqual(p.steps[2].type === 'interview' && p.steps[2].questions, ['Why?', 'How?']);
  const q = p.steps[3].type === 'question' ? p.steps[3].question : null;
  assert.equal(q?.kind, 'single_choice');
  assert.deepEqual(q?.options, ['a', 'b']);
});

test('step ids and question ids are made unique and titles filled', () => {
  const p = normalizeProtocol({
    steps: [
      { id: 'a', type: 'instruction', script: 'x' },
      { id: 'a', type: 'instruction', script: 'y' },
      { type: 'task' },
      { type: 'task' },
      { id: 'q', type: 'question', question: { id: 'same', prompt: '1' } },
      { id: 'q2', type: 'question', question: { id: 'same', prompt: '2' } },
    ],
  });
  const ids = p.steps.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids.slice(0, 4), ['a', 'a_2', 'task_1', 'task_2']);
  assert.equal(p.steps[2].title, 'Task 1');
  const qids = p.steps.flatMap((s) => (s.type === 'question' ? [s.question.id] : []));
  assert.equal(new Set(qids).size, 2);
});

test('structural errors are rejected', () => {
  assert.equal(ProtocolSchema.safeParse({ steps: [{ type: 'video' }] }).success, false);
  assert.equal(ProtocolSchema.safeParse({ steps: 'nope' }).success, false);
  assert.equal(ProtocolSchema.safeParse('x').success, false);
  assert.throws(() => normalizeProtocol({ steps: [{ type: 'questionnaire', instrument: 'XYZ' }] }));
});

test('assistance ladder, soft limit and app-visible interview steps round-trip', () => {
  const p = starterProtocol('Acme Shop');
  p.steps = [
    { id: 'look', type: 'instruction', title: 'Look', script: 'Take a look.', showApp: true, exploreSeconds: 30, startPath: '/ChineseEVs' },
    { id: 'mm', type: 'interview', title: 'Mental model', goal: 'g', questions: ['What do you think this page is for?'], showApp: true, startPath: '/ChineseEVs' },
    {
      id: 't1', type: 'task', title: 'T1', instruction: 'Do it.', successCriteria: 's', successRules: [], probes: [], timeLimitSec: 300, softLimitSec: 120,
      assistance: { generalPrompts: ['What are you looking for right now?', 'What on the page might help?'], firstAfterSec: 60, gapSec: 30, directCue: 'Try the filters.' },
    },
  ];
  assert.deepEqual(normalizeProtocol(p).steps, JSON.parse(JSON.stringify(p.steps)));
});

test('observation checklist: valid items round-trip, ids are made unique and slug-safe, scopes follow step ids', () => {
  const p = normalizeProtocol({
    steps: [
      { type: 'task', id: 'Find Thread', title: 'Find', instruction: 'x' },
      { type: 'interview', id: 'talk', title: 'Talk', questions: ['a'], showApp: true },
    ],
    observations: [
      {
        id: 'pill',
        label: 'Clicked a category pill',
        description: ' any pill ',
        steps: ['Find Thread', 'gone'],
        rules: [
          { type: 'click_matches', selector: '.pill' },
          { type: 'hover_matches', selector: 'mark.hl', minMs: '600' },
          { type: 'hover_matches', text: 'Modified' },
        ],
      },
      { label: 'Said clutter', rules: [{ type: 'said_matches', pattern: 'overwhelm|clutter|too much' }] },
      { label: 'Said clutter', rules: [{ type: 'url_matches', pattern: '/thread/\\d+' }, { type: 'custom_event', name: 'tip_open' }, { type: 'element_visible', selector: '#more' }, { type: 'text_visible', text: 'more' }] },
    ],
    requirements: { desktopOnly: 'true' },
  });
  assert.deepEqual(p.observations!.map((o) => o.id), ['pill', 'said_clutter', 'said_clutter_2']);
  assert.deepEqual(p.observations![0].steps, ['Find_Thread'], 'scope uses the normalized step id; unknown steps are dropped');
  assert.equal(p.observations![0].description, 'any pill');
  assert.deepEqual(p.observations![0].rules[1], { type: 'hover_matches', selector: 'mark.hl', minMs: 600 });
  assert.equal(p.observations![1].steps, undefined, 'no scope = every step that shows the app');
  assert.equal(p.observations![2].rules.length, 4);
  assert.deepEqual(p.requirements, { desktopOnly: true });
  // Stable: what is stored parses to itself.
  assert.deepEqual(normalizeProtocol(p), p);
});

test('protocols without the new fields are stored exactly as before', () => {
  const p = normalizeProtocol(starterProtocol('Acme'));
  assert.ok(!('observations' in p) && !('requirements' in p));
  assert.ok(!('observations' in normalizeProtocol({ observations: [] })));
  assert.ok(!('requirements' in normalizeProtocol({ requirements: { desktopOnly: false } })));
});

test('observation checklist: bad rules, patterns, duplicate ids and too many items are rejected', () => {
  const withRule = (rule: unknown) => ({ observations: [{ id: 'a', label: 'A', rules: [rule] }] });
  const bad: unknown[] = [
    { type: 'said_matches', pattern: '(' }, // does not compile
    { type: 'said_matches', pattern: 'x'.repeat(201) }, // too long
    { type: 'said_matches', pattern: '(a+)+$' }, // catastrophic backtracking
    { type: 'said_matches', pattern: '(\\w+\\s?){2,}!' },
    { type: 'said_matches', pattern: '' },
    { type: 'url_matches', pattern: '[' },
    { type: 'hover_matches' }, // needs a selector or text
    { type: 'click_matches', selector: '' },
    { type: 'hover_matches', selector: '.a', minMs: 5 },
    { type: 'element_visible', selector: '<script>' },
    { type: 'looked_at', selector: '.a' },
  ];
  for (const r of bad) assert.throws(() => normalizeProtocol(withRule(r)), `should reject ${JSON.stringify(r)}`);
  for (const ok of ['overwhelm(ing|ed)?', 'too (much|many)', '\\bmodified\\b', '(a|b)+c'])
    assert.doesNotThrow(() => normalizeProtocol(withRule({ type: 'said_matches', pattern: ok })), ok);

  assert.throws(() => normalizeProtocol({ observations: [{ id: 'same', label: 'A', rules: [] }, { id: 'same', label: 'B', rules: [] }] }), /Duplicate observation id/);
  const many = (n: number) => ({ observations: Array.from({ length: n }, (_, i) => ({ label: `O${i}`, rules: [] })) });
  assert.equal(normalizeProtocol(many(40)).observations!.length, 40);
  assert.throws(() => normalizeProtocol(many(41)));
});
