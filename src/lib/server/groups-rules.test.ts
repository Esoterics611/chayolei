// The open groups (docs/MAAYAN.md §9; sefer-forge docs/onboarding.md), held by firestore.rules; run against the emulator (`npm test`).
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, it, expect } from 'vitest';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import type { RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, deleteDoc, doc, getDocs, increment, limit, orderBy, query, serverTimestamp, setDoc, updateDoc, where, writeBatch } from 'firebase/firestore';

let env: RulesTestEnvironment;
beforeAll(async () => {
  const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST ?? '').split(':');
  env = await initializeTestEnvironment({
    projectId: process.env.GCLOUD_PROJECT,
    firestore: { rules: readFileSync('firestore.rules', 'utf8'), host, port: Number(port) },
  });
});
afterAll(async () => { await env?.cleanup(); });

const G = 'groups/padah-beshalom';
const anon = (uid: string) => env.authenticatedContext(uid, { firebase: { sign_in_provider: 'anonymous' } }).firestore();
const post = (uid: string, extra: Record<string, unknown> = {}) => ({ kind: 'msg', uid, name: 'משה', place: 'צפת', text: 'שלום', parentId: null, teacher: false, hidden: false, at: serverTimestamp(), ...extra });
const here = (uid: string, extra: Record<string, unknown> = {}) => post(uid, { kind: 'here', text: '', ...extra });
async function send(db: ReturnType<typeof anon>, uid: string, extra: Record<string, unknown> = {}, id?: string) {
  const b = writeBatch(db);
  b.set(doc(db, `${G}/pace/${uid}`), { last: serverTimestamp() });
  b.set(id ? doc(db, `${G}/posts/${id}`) : doc(collection(db, `${G}/posts`)), post(uid, extra));
  return b.commit();
}

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async ctx => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'maayanMembers/teacher'), { uid: 'teacher', name: 'המלמד', teacher: true });
    await setDoc(doc(db, `${G}/posts/shown`), { ...post('x'), at: new Date() });
    await setDoc(doc(db, `${G}/posts/hid`), { ...post('x'), hidden: true, at: new Date() });
  });
});

describe('reading', () => {
  it('anyone, signed in or not, reads what is not hidden', async () => {
    const db = env.unauthenticatedContext().firestore();
    await assertSucceeds(getDocs(query(collection(db, `${G}/posts`), where('hidden', '==', false), orderBy('at', 'desc'), limit(300))));
    await assertFails(getDocs(query(collection(db, `${G}/posts`), orderBy('at', 'desc'))));
  });
  it('the teacher reads everything', async () => {
    const db = env.authenticatedContext('teacher').firestore();
    const s = await assertSucceeds(getDocs(query(collection(db, `${G}/posts`), orderBy('at', 'desc'))));
    expect(s.size).toBe(2);
  });
});

describe('checking in', () => {
  it('once each, under its own id, and again later', async () => {
    const db = anon('a');
    await assertSucceeds(setDoc(doc(db, `${G}/posts/here_a`), here('a')));
    await assertSucceeds(setDoc(doc(db, `${G}/posts/here_a`), here('a', { name: 'אברהם' })));
    await assertFails(setDoc(doc(db, `${G}/posts/here_b`), here('a')));
    await assertFails(setDoc(doc(db, `${G}/posts/here_b`), here('b')));
  });
  it('not by someone with no identity at all', async () => {
    await assertFails(setDoc(doc(env.unauthenticatedContext().firestore(), `${G}/posts/here_a`), here('a')));
  });
  it('not as the teacher, not with text, not too long a name', async () => {
    const db = anon('a');
    await assertFails(setDoc(doc(db, `${G}/posts/here_a`), here('a', { teacher: true })));
    await assertFails(setDoc(doc(db, `${G}/posts/here_a`), here('a', { text: 'x' })));
    await assertFails(setDoc(doc(db, `${G}/posts/here_a`), here('a', { name: 'א'.repeat(41) })));
  });
  it('a hidden check-in cannot un-hide itself', async () => {
    await env.withSecurityRulesDisabled(c => setDoc(doc(c.firestore(), `${G}/posts/here_a`), { ...here('a'), hidden: true, at: new Date() }));
    await assertFails(setDoc(doc(anon('a'), `${G}/posts/here_a`), here('a')));
  });
});

describe('writing', () => {
  it('a message, paced: a second at once is refused', async () => {
    const db = anon('a');
    await assertSucceeds(send(db, 'a'));
    await assertFails(send(db, 'a', { text: 'עוד' }));
  });
  it('a message without the pace document is refused', async () => {
    await assertFails(setDoc(doc(collection(anon('a'), `${G}/posts`)), post('a')));
  });
  it('sizes, owner and fields are held', async () => {
    await assertFails(send(anon('a'), 'a', { text: '' }));
    await assertFails(send(anon('b'), 'b', { text: 'א'.repeat(1001) }));
    await assertFails(send(anon('c'), 'x'));
    await assertFails(send(anon('d'), 'd', { hidden: true }));
    await assertFails(send(anon('e'), 'e', { extra: 1 }));
    await assertFails(send(anon('f'), 'f', { teacher: true }));
  });
  it('a reply to a shown message, not to a hidden one or to a reply', async () => {
    await assertSucceeds(send(anon('a'), 'a', { parentId: 'shown' }, 'r1'));
    await assertFails(send(anon('b'), 'b', { parentId: 'hid' }));
    await assertFails(send(anon('c'), 'c', { parentId: 'r1' }));
  });
  it('the teacher writes marked as the teacher', async () => {
    await assertSucceeds(send(env.authenticatedContext('teacher').firestore(), 'teacher', { teacher: true }));
  });
});

describe('reading one\'s own hidden posts', () => {
  it('the author reads their hidden post and its reason; others do not', async () => {
    await env.withSecurityRulesDisabled(c => setDoc(doc(c.firestore(), `${G}/posts/mine`), { ...post('a'), hidden: true, hideReason: 'נא לשאול על המאמר', at: new Date() }));
    await assertSucceeds(getDocs(query(collection(anon('a'), `${G}/posts`), where('uid', '==', 'a'), where('hidden', '==', true))));
    await assertFails(getDocs(query(collection(anon('b'), `${G}/posts`), where('uid', '==', 'a'), where('hidden', '==', true))));
  });
});

const also = (db: ReturnType<typeof anon>, uid: string, postId: string, by = 1) => {
  const b = writeBatch(db);
  b.set(doc(db, `${G}/also/${postId}_${uid}`), { post: postId, uid, at: serverTimestamp() });
  b.update(doc(db, `${G}/posts/${postId}`), { also: increment(by) });
  return b.commit();
};

describe('"גם אני תהיתי" and "תודה"', () => {
  beforeEach(async () => {
    await env.withSecurityRulesDisabled(async c => {
      const db = c.firestore();
      await setDoc(doc(db, `${G}/posts/q`), { ...post('x'), at: new Date() });
      await setDoc(doc(db, `${G}/posts/reply`), { ...post('y', { parentId: 'q' }), at: new Date() });
      await setDoc(doc(db, `${G}/posts/answer`), { ...post('teacher', { parentId: 'q', teacher: true }), at: new Date() });
    });
  });
  it('a reader adds one to another\'s question, once', async () => {
    await assertSucceeds(also(anon('a'), 'a', 'q'));
    await assertFails(also(anon('a'), 'a', 'q'));
    await assertSucceeds(also(anon('b'), 'b', 'q'));
  });
  it('one "תודה" on the teacher\'s answer', async () => {
    await assertSucceeds(also(anon('a'), 'a', 'answer'));
  });
  it('not on one\'s own post, a reader\'s reply, a hidden post; not by two; not without the marker', async () => {
    await assertFails(also(anon('x'), 'x', 'q'));
    await assertFails(also(anon('a'), 'a', 'reply'));
    await assertFails(also(anon('a'), 'a', 'hid'));
    await assertFails(also(anon('a'), 'a', 'q', 2));
    await assertFails(updateDoc(doc(anon('a'), `${G}/posts/q`), { also: increment(1) }));
    await assertFails(setDoc(doc(anon('a'), `${G}/also/q_a`), { post: 'q', uid: 'a', at: serverTimestamp() }));
  });
  it('not by someone with no identity', async () => {
    await assertFails(updateDoc(doc(env.unauthenticatedContext().firestore(), `${G}/posts/q`), { also: increment(1) }));
  });
});

describe('deleting and hiding', () => {
  it('the author deletes their own, no one else', async () => {
    await assertSucceeds(send(anon('a'), 'a', {}, 'm'));
    await assertFails(deleteDoc(doc(anon('b'), `${G}/posts/m`)));
    await assertSucceeds(deleteDoc(doc(anon('a'), `${G}/posts/m`)));
  });
  it('only the teacher hides, and only that field', async () => {
    await assertFails(updateDoc(doc(anon('a'), `${G}/posts/shown`), { hidden: true }));
    await assertFails(updateDoc(doc(anon('x'), `${G}/posts/shown`), { hidden: true }));
    const t = env.authenticatedContext('teacher').firestore();
    await assertFails(updateDoc(doc(t, `${G}/posts/shown`), { hidden: true, text: 'x' }));
    await assertSucceeds(updateDoc(doc(t, `${G}/posts/shown`), { hidden: true }));
    await assertSucceeds(updateDoc(doc(t, `${G}/posts/hid`), { hidden: false }));
    await assertSucceeds(updateDoc(doc(t, `${G}/posts/shown`), { hidden: true, hideReason: 'נא לשאול על המאמר' }));
    await assertFails(updateDoc(doc(t, `${G}/posts/shown`), { hideReason: 'א'.repeat(201) }));
  });
  it('a message cannot be edited by its author', async () => {
    await assertSucceeds(send(anon('a'), 'a', {}, 'm'));
    await assertFails(updateDoc(doc(anon('a'), `${G}/posts/m`), { text: 'אחר' }));
  });
});
