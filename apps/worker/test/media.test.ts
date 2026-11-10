import assert from "node:assert/strict";
import test from "node:test";
import { createMediaStore, type ObjectStore } from "../src/media";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]);
const GIF = Buffer.from("GIF89a");
const SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>');

test("图片产物按文件头保存真实扩展名", async () => {
  const samples = [
    ["png", PNG],
    ["jpg", JPEG],
    ["webp", WEBP],
    ["gif", GIF],
    ["svg", SVG],
  ] as const;
  for (const [ext, buf] of samples) {
    const puts: { key: string; buf: Buffer }[] = [];
    const oss: ObjectStore = {
      put: async (key, value) => {
        puts.push({ key, buf: value });
        return {};
      },
      delete: async () => ({}),
    };
    const store = createMediaStore(oss);
    const key = await store.saveImage(7, buf.toString("base64"));
    assert.match(key, new RegExp(`^assets/generated/images/7/[0-9a-f]{32}\\.${ext}$`));
    assert.deepEqual(puts[0].buf, buf);
  }
});

test("data URL 前缀、空白与缺失 base64 padding 均可解码", async () => {
  let saved: Buffer | undefined;
  const oss: ObjectStore = {
    put: async (_key, buf) => {
      saved = buf;
      return {};
    },
    delete: async () => ({}),
  };
  const store = createMediaStore(oss);
  const b64 = GIF.toString("base64").replace(/=+$/, "");
  await store.saveImage(7, `data:image/gif;base64,${b64.slice(0, 3)}\n${b64.slice(3)}`);
  assert.deepEqual(saved, GIF);
});

test("未知图片格式不上传", async () => {
  let puts = 0;
  const oss: ObjectStore = {
    put: async () => {
      puts++;
      return {};
    },
    delete: async () => ({}),
  };
  const store = createMediaStore(oss);
  await assert.rejects(
    () => store.saveImage(7, Buffer.from("not an image").toString("base64")),
    /无法识别的图片格式/
  );
  assert.equal(puts, 0);
});
