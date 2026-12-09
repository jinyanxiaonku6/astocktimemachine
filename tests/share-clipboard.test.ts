import assert from "node:assert/strict";
import test from "node:test";
import { copyShareImageToClipboard, imageClipboardSupported } from "../lib/challenge/share-card";

type FakeWindow = { isSecureContext?: boolean; ClipboardItem?: unknown };

function setGlobal(name: "window" | "navigator", value: unknown) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

function install(options: {
  secure?: boolean;
  supports?: ((type: string) => boolean) | "none";
  hasClipboardItem?: boolean;
  write?: (items: unknown[]) => Promise<void>;
}) {
  const constructed: Array<Record<string, unknown>> = [];
  class FakeClipboardItem {
    static supports = options.supports === "none" ? undefined : options.supports;
    constructor(items: Record<string, unknown>) {
      constructed.push(items);
    }
  }
  const win: FakeWindow = { isSecureContext: options.secure ?? true };
  if (options.hasClipboardItem ?? true) win.ClipboardItem = FakeClipboardItem;
  setGlobal("window", win);
  setGlobal("navigator", { clipboard: options.write ? { write: options.write } : undefined });
  return constructed;
}

const png = () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" });

test("image clipboard: unsupported without ClipboardItem or clipboard.write", () => {
  install({ hasClipboardItem: false, write: async () => {} });
  assert.equal(imageClipboardSupported(), false);
  install({ supports: "none" });
  assert.equal(imageClipboardSupported(), false);
  install({ secure: false, supports: "none", write: async () => {} });
  assert.equal(imageClipboardSupported(), false);
});

test("image clipboard: respects ClipboardItem.supports('image/png')", () => {
  install({ supports: (type) => type === "image/png", write: async () => {} });
  assert.equal(imageClipboardSupported(), true);
  install({ supports: () => false, write: async () => {} });
  assert.equal(imageClipboardSupported(), false);
});

test("copy: writes image/png through ClipboardItem synchronously and reports copied", async () => {
  let resolveWrite: () => void = () => {};
  const calls: unknown[][] = [];
  const constructed = install({
    supports: () => true,
    write: (items) => {
      calls.push(items);
      return new Promise<void>((resolve) => {
        resolveWrite = resolve;
      });
    },
  });
  const result = copyShareImageToClipboard(png());
  // 写入在返回 Promise 之前就已发起（同一用户手势内）
  assert.equal(calls.length, 1);
  assert.equal(constructed.length, 1);
  const payload = constructed[0]["image/png"];
  assert.ok(payload instanceof Promise);
  const blob = (await payload) as Blob;
  assert.equal(blob.type, "image/png");
  resolveWrite();
  assert.equal(await result, "copied");
});

test("copy: unsupported browser and rejected write are not reported as copied", async () => {
  install({ hasClipboardItem: false, write: async () => {} });
  assert.equal(await copyShareImageToClipboard(png()), "unsupported");
  install({
    supports: () => true,
    write: () => Promise.reject(new DOMException("denied", "NotAllowedError")),
  });
  assert.equal(await copyShareImageToClipboard(png()), "failed");
});

test("copy: blob without image/png type is labelled image/png", async () => {
  const constructed = install({ supports: "none", write: async () => {} });
  assert.equal(await copyShareImageToClipboard(new Blob([new Uint8Array([1, 2, 3])])), "copied");
  const blob = (await (constructed[0]["image/png"] as Promise<Blob>)) as Blob;
  assert.equal(blob.type, "image/png");
});
