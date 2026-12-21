// Never writes to units. Default is a read-only preview; --apply publishes a new immutable version.
const admin = require('firebase-admin');
const { createHash, randomUUID } = require('crypto');
const PROJECT = 'math-app-26c77';
const ROOT = 'kanji_battle_pools';

function initialize() {
  const { Firestore } = require('@google-cloud/firestore');
  if (process.env.FIRESTORE_EMULATOR_HOST || process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    return new Firestore({ projectId: PROJECT });
  }
  // Reuse the CLI login in memory; never display or persist credentials.
  const { configstore } = require('firebase-tools/lib/configstore');
  const refreshToken = configstore.get('tokens')?.refresh_token;
  if (!refreshToken) throw new Error('Firebase CLI login required.');
  const { clientId, clientSecret } = require('firebase-tools/lib/api');
  return new Firestore({ projectId: PROJECT, credentials: {
    type: 'authorized_user', client_id: clientId(), client_secret: clientSecret(), refresh_token: refreshToken,
  } });
}

function normalizeUnitGrade(value) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric >= 1 && numeric <= 6 ? numeric : 1;
}

function parseGradeArg() {
  const gradeArg = process.argv.find((arg) => arg.startsWith('--grade='));
  if (gradeArg) {
    const parsed = Number(gradeArg.split('=')[1]);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 6) {
      throw new Error('Invalid --grade value. Expected integer 1..6.');
    }
    return parsed;
  }
  return 1;
}

async function readSource(db, grade = 1) {
  const targetGrade = normalizeUnitGrade(grade);
  const units = await db.collection('units').get();
  const questions = [];
  const fingerprints = [];
  let unitCount = 0;
  for (const unit of units.docs) {
    const data = unit.data();
    if (![data.subject, data.baseSubject].some(value => value === 'kanji' || value === '漢字')) continue;
    if (normalizeUnitGrade(data.grade) !== targetGrade) continue;
    unitCount++;
    fingerprints.push([unit.ref.path, unit.updateTime.toMillis()]);
    const embedded = Array.isArray(data.questions) && data.questions.length > 0;
    const rows = embedded ? data.questions.map((q, i) => ({ ...q, id: String(q.id ?? i) }))
      : (await db.collection(`${unit.ref.path}/questions`).get()).docs.map(q => {
        fingerprints.push([q.ref.path, q.updateTime.toMillis()]);
        return { ...q.data(), id: q.id };
      });
    for (const q of rows) {
      const answer = q.answer_index !== undefined && Array.isArray(q.options)
        ? q.options[Number(q.answer_index) - 1] : q.answer;
      if (typeof answer !== 'string' || !answer.trim() || (!q.question_text && !q.image_url)) {
        throw new Error(`Invalid question: ${unit.id}/${q.id}; publication aborted.`);
      }
      questions.push({ sourceUnitId: unit.id, sourceQuestionId: q.id, question_text: String(q.question_text || ''),
        answer: answer.trim(), image_url: q.image_url || null, explanation: String(q.explanation || '') });
    }
  }
  const hash = createHash('sha256').update(JSON.stringify(fingerprints.sort())).digest('hex');
  return { questions, unitCount, hash };
}

async function publishPoolForGrade(db, grade, apply) {
  const source = await readSource(db, grade);
  if (source.questions.length < 10) {
    console.log(JSON.stringify({ mode: apply ? 'apply' : 'preview', project: PROJECT, grade, skipped: true, reason: 'fewer_than_10_questions', sourceUnits: source.unitCount, questions: source.questions.length }));
    return false;
  }
  console.log(JSON.stringify({ mode: apply ? 'apply' : 'preview',
    project: PROJECT, grade, activeDoc: `${ROOT}/active_g${grade}`, sourceUnits: source.unitCount, questions: source.questions.length, sourceFingerprint: source.hash }));
  if (!apply) return true;
  const version = randomUUID();
  const versionRef = db.doc(`${ROOT}/${version}`);
  await versionRef.create({ status: 'building', grade, createdAt: admin.firestore.FieldValue.serverTimestamp() });
  for (let i = 0; i < source.questions.length; i += 400) {
    const batch = db.batch();
    source.questions.slice(i, i + 400).forEach((q, index) => batch.create(versionRef.collection('questions').doc(String(i + index)), q));
    await batch.commit();
  }
  const copied = await versionRef.collection('questions').get();
  if (copied.size !== source.questions.length || copied.docs.some(q =>
    JSON.stringify(q.data(), Object.keys(q.data()).sort()) !== JSON.stringify(source.questions[Number(q.id)], Object.keys(q.data()).sort()))) {
    throw new Error(`Copy verification failed for grade ${grade}; active version unchanged.`);
  }
  const after = await readSource(db, grade);
  if (after.hash !== source.hash) throw new Error(`Source changed during copy for grade ${grade}; active version unchanged.`);
  const metadata = { version, grade, count: copied.size, sourceUnitCount: source.unitCount, sourceFingerprint: source.hash,
    status: 'ready', publishedAt: admin.firestore.FieldValue.serverTimestamp() };
  const batch = db.batch();
  batch.set(versionRef, metadata, { merge: true });
  batch.set(db.doc(`${ROOT}/active_g${grade}`), metadata);
  await batch.commit();
  console.log(JSON.stringify({ grade, activeDoc: `${ROOT}/active_g${grade}`, publishedVersion: version, verifiedQuestions: copied.size, sourceUnchanged: true }));
  return true;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const allGrades = process.argv.includes('--all-grades');
  const grades = allGrades ? [1, 2, 3, 4, 5, 6] : [parseGradeArg()];
  const db = initialize();
  try {
    for (const grade of grades) {
      const ok = await publishPoolForGrade(db, grade, apply);
      if (!allGrades && !ok) {
        throw new Error(`At least 10 valid kanji questions required for grade ${grade}.`);
      }
    }
  } finally { await db.terminate(); }
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { readSource };
