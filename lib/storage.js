import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Firestore } from "@google-cloud/firestore";
import { Storage } from "@google-cloud/storage";
import { samplePosts } from "./board";

export const mode = () => process.env.BOARD_STORAGE || "preview";
const directory = () => process.env.BOARD_DATA_DIR || join(process.cwd(), ".board-data");
const filename = () => join(directory(), "board.json");
const run = promisify(execFile);
const table = () => process.env.BOARD_TABLE;
const bucket = () => process.env.BOARD_BUCKET;
const collection = () => process.env.BOARD_COLLECTION || "announcements";
let firestoreClient;
let storageClient;

function firestore() {
  if (!process.env.GOOGLE_CLOUD_PROJECT && !process.env.GCLOUD_PROJECT) {
    throw new Error("Set GOOGLE_CLOUD_PROJECT for GCP storage.");
  }
  firestoreClient ||= new Firestore({
    projectId: process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT,
  });
  return firestoreClient;
}

function gcpBucket() {
  if (!bucket()) throw new Error("Set BOARD_BUCKET for GCP storage.");
  storageClient ||= new Storage();
  return storageClient.bucket(bucket());
}

function readLocal() {
  if (existsSync(filename())) return JSON.parse(readFileSync(filename(), "utf8"));
  return { posts: samplePosts.map((post) => ({ ...post, revision: 1 })), attachments: {} };
}

function saveLocal(state) {
  mkdirSync(directory(), { recursive: true });
  const temporary = join(directory(), randomUUID() + ".tmp");
  writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
  renameSync(temporary, filename());
}

async function aws(...args) {
  const { stdout } = await run("aws", [...args, "--output", "json", "--no-cli-pager"], {
    timeout: 20000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  });
  return stdout.trim() ? JSON.parse(stdout) : {};
}

async function withTemporaryFile(useFile) {
  const temporary = await mkdtemp(join(tmpdir(), "board-"));
  try {
    return await useFile(join(temporary, "attachment.pdf"));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function listPosts() {
  if (mode() === "preview") return samplePosts;
  if (mode() === "local") return readLocal().posts;
  if (mode() === "gcp") {
    const snapshot = await firestore().collection(collection()).get();
    return snapshot.docs.map((document) => document.data().post);
  }
  const result = await aws("dynamodb", "scan", "--table-name", table(), "--consistent-read");
  return result.Items.map((item) => JSON.parse(item.payload.S));
}

export class Conflict extends Error {}

export async function savePost(post, previous, pdf) {
  if (mode() === "local") {
    const state = readLocal();
    const current = state.posts.find((item) => item.id === post.id);
    if (current?.revision !== previous?.revision) throw new Conflict();
    state.posts = [...state.posts.filter((item) => item.id !== post.id), post];
    if (pdf) state.attachments[post.attachment.key] = pdf.toString("base64");
    if (previous?.attachment && previous.attachment.key !== post.attachment?.key) {
      delete state.attachments[previous.attachment.key];
    }
    saveLocal(state);
    return;
  }

  if (mode() === "gcp") {
    const db = firestore();
    const ref = db.collection(collection()).doc(post.id);
    let uploaded = false;
    if (pdf) {
      await gcpBucket().file(post.attachment.key).save(pdf, {
        resumable: false,
        metadata: { contentType: "application/pdf", cacheControl: "private, no-store" },
      });
      uploaded = true;
    }
    try {
      await db.runTransaction(async (transaction) => {
        const snapshot = await transaction.get(ref);
        const current = snapshot.exists ? snapshot.data().post : undefined;
        if (current?.revision !== previous?.revision) throw new Conflict();
        transaction.set(ref, { post, updatedAt: new Date().toISOString() });
      });
    } catch (error) {
      if (uploaded) await deleteGcpAttachment(post.attachment);
      throw error;
    }
    if (previous?.attachment?.key !== post.attachment?.key) {
      await deleteGcpAttachment(previous?.attachment);
    }
    return;
  }

  if (pdf) {
    await withTemporaryFile(async (path) => {
      await writeFile(path, pdf);
      await aws("s3api", "put-object", "--bucket", bucket(), "--key", post.attachment.key,
        "--body", path, "--content-type", "application/pdf");
    });
  }
  try {
    const condition = previous
      ? ["--condition-expression", "revision = :previous", "--expression-attribute-values",
        JSON.stringify({ ":previous": { N: String(previous.revision) } })]
      : ["--condition-expression", "attribute_not_exists(id)"];
    await aws("dynamodb", "put-item", "--table-name", table(), "--item", JSON.stringify({
      id: { S: post.id }, revision: { N: String(post.revision) }, payload: { S: JSON.stringify(post) },
    }), ...condition);
  } catch (error) {
    if (!error.stderr?.includes("ConditionalCheckFailedException")) throw error;
    if (pdf) await deleteAttachment(post.attachment);
    throw new Conflict();
  }
  if (previous?.attachment?.key !== post.attachment?.key) await deleteAttachment(previous?.attachment);
}

async function deleteAttachment(attachment) {
  if (!attachment) return;
  try {
    await aws("s3api", "delete-object", "--bucket", bucket(), "--key", attachment.key);
  } catch (error) {
    console.error("Could not remove an unlinked attachment:", error.code);
  }
}

async function deleteGcpAttachment(attachment) {
  if (!attachment) return;
  try {
    await gcpBucket().file(attachment.key).delete({ ignoreNotFound: true });
  } catch (error) {
    console.error("Could not remove an unlinked GCP attachment:", error.code);
  }
}

export async function deletePost(post) {
  if (mode() === "local") {
    const state = readLocal();
    const current = state.posts.find((item) => item.id === post.id);
    if (current?.revision !== post.revision) throw new Conflict();
    state.posts = state.posts.filter((item) => item.id !== post.id);
    if (post.attachment) delete state.attachments[post.attachment.key];
    saveLocal(state);
    return;
  }
  if (mode() === "gcp") {
    const ref = firestore().collection(collection()).doc(post.id);
    await firestore().runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      const current = snapshot.exists ? snapshot.data().post : undefined;
      if (current?.revision !== post.revision) throw new Conflict();
      transaction.delete(ref);
    });
    await deleteGcpAttachment(post.attachment);
    return;
  }
  try {
    await aws("dynamodb", "delete-item", "--table-name", table(), "--key", JSON.stringify({ id: { S: post.id } }),
      "--condition-expression", "revision = :previous", "--expression-attribute-values",
      JSON.stringify({ ":previous": { N: String(post.revision) } }));
  } catch (error) {
    if (error.stderr?.includes("ConditionalCheckFailedException")) throw new Conflict();
    throw error;
  }
  await deleteAttachment(post.attachment);
}

export async function download(attachment) {
  if (mode() === "local") {
    const encoded = readLocal().attachments[attachment.key];
    return encoded ? Buffer.from(encoded, "base64") : null;
  }
  if (mode() === "gcp") {
    try {
      const [bytes] = await gcpBucket().file(attachment.key).download();
      return bytes;
    } catch (error) {
      if (error.code === 404) return null;
      throw error;
    }
  }
  return withTemporaryFile(async (path) => {
    await aws("s3api", "get-object", "--bucket", bucket(), "--key", attachment.key, path);
    return readFile(path);
  });
}
