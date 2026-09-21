// oss 单测：signatureUrl 是纯本地计算（HMAC 签名，无网络），可用假凭据建客户端。

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import OSS from "ali-oss";
import {
  createOssClient,
  createSignUrl,
  isAssetKey,
  isOwnAssetKey,
  resignAssetUrl,
} from "../src/oss";
import type { AppConfig } from "../src/config";

const FAKE_CONFIG = {
  oss: {
    accessKeyId: "fake-ak-id",
    accessKeySecret: "fake-ak-secret",
    region: "oss-cn-beijing",
    bucket: "lf-test-bucket",
  },
} as AppConfig;

const KEY = "assets/generated/videos/7/abcdef0123456789abcdef0123456789.mp4";

test("isAssetKey 各分支", () => {
  assert.equal(isAssetKey("assets/images/7/a.png"), true);
  assert.equal(isAssetKey("assets/generated/images/7/a.png"), true);
  assert.equal(isAssetKey("assets/中文 目录/x.png"), false); // 空格拒绝
  assert.equal(isAssetKey("assets/中文目录/图.png"), true); // 中文允许
  assert.equal(isAssetKey("assets/../secret"), false); // 路径穿越拒绝
  assert.equal(isAssetKey("assets/images/%2e%2e/x"), true); // 编码点不是字面 ..
  assert.equal(isAssetKey("other/images/a.png"), false);
  assert.equal(isAssetKey("assets/images/a.png?x=1"), false);
  assert.equal(isAssetKey(123), false);
  assert.equal(isAssetKey(""), false);
});

test("isOwnAssetKey 各分支", () => {
  // 本人用户目录
  assert.equal(isOwnAssetKey("assets/images/7/a.png", 7), true);
  assert.equal(isOwnAssetKey("assets/generated/videos/7/a.mp4", 7), true);
  // 他人用户目录
  assert.equal(isOwnAssetKey("assets/images/8/a.png", 7), false);
  assert.equal(isOwnAssetKey("assets/generated/images/8/a.png", 7), false);
  // 历史扁平文件（多用户改造前）：对所有用户可见
  assert.equal(isOwnAssetKey("assets/images/legacy.png", 7), true);
  assert.equal(isOwnAssetKey("assets/docs/legacy.pdf", 99), true);
  // generated 下的扁平路径不属于历史兼容（assets/generated/<dir>/<file> 无用户段）
  assert.equal(isOwnAssetKey("assets/generated/images/legacy.png", 7), false);
  // 未知目录 / 非法 key
  assert.equal(isOwnAssetKey("assets/unknown/7/a.png", 7), false);
  assert.equal(isOwnAssetKey("assets/../etc/passwd", 7), false);
});

test("createOssClient 可构造（纯本地，不发请求）", () => {
  const oss = createOssClient(FAKE_CONFIG);
  assert.ok(oss instanceof OSS);
});

test("signUrl 跨实例稳定性：同一 300s 窗口内两个独立签名函数产出完全相同 URL", () => {
  // 固定时间：避开窗口边界（now+3600 距 300s 边界留足余量）
  const base = 1_700_000_012_000; // 任意固定毫秒
  mock.timers.enable({ apis: ["Date"], now: base });
  try {
    const oss1 = createOssClient(FAKE_CONFIG);
    const oss2 = createOssClient(FAKE_CONFIG); // 模拟另一个 API 实例
    const sign1 = createSignUrl(oss1);
    const sign2 = createSignUrl(oss2);

    const url1 = sign1(KEY);
    const url2 = sign2(KEY);
    assert.equal(url1, url2); // 跨实例完全一致
    assert.equal(sign1(KEY), url1); // 实例内缓存命中，稳定
    assert.match(url1, /Expires=\d+/);

    // 窗口对齐：Expires 是 300 的整数倍
    const expires = Number(/Expires=(\d+)/.exec(url1)![1]);
    assert.equal(expires % 300, 0);
    // 且在未来约 1 小时（3600s 向上对齐到窗口边界）
    const nowSec = Math.round(Date.now() / 1000);
    assert.ok(expires - nowSec >= 3600 && expires - nowSec < 3600 + 300);

    // 伪造时间跨窗口（+300s）：新实例重签的 URL 变化
    mock.timers.setTime(base + 300_000);
    const sign3 = createSignUrl(createOssClient(FAKE_CONFIG));
    const url3 = sign3(KEY);
    assert.notEqual(url3, url1);
    const expires3 = Number(/Expires=(\d+)/.exec(url3)![1]);
    assert.equal(expires3, expires + 300);
    // 旧实例仍在 5 分钟余量内：返回缓存的旧 URL（防前端轮询 src 抖动，坑 3）
    assert.equal(sign1(KEY), url1);
  } finally {
    mock.timers.reset();
  }
});

test("signUrl disposition 参与缓存键：附件签名与普通签名独立", () => {
  mock.timers.enable({ apis: ["Date"], now: 1_700_000_012_000 });
  try {
    const sign = createSignUrl(createOssClient(FAKE_CONFIG));
    const plain = sign(KEY);
    const attach = sign(KEY, 3600, "attachment; filename*=UTF-8''a.mp4");
    assert.notEqual(plain, attach);
    assert.ok(attach.includes("response-content-disposition="));
  } finally {
    mock.timers.reset();
  }
});

test("resignAssetUrl：OSS 对象地址重签，其他路径原样返回", () => {
  mock.timers.enable({ apis: ["Date"], now: 1_700_000_012_000 });
  try {
    const sign = createSignUrl(createOssClient(FAKE_CONFIG));
    assert.equal(resignAssetUrl(sign, null), null);
    assert.equal(resignAssetUrl(sign, "https://other.com/x/y"), "https://other.com/x/y");
    const raw = `https://lf-test-bucket.oss-cn-beijing.aliyuncs.com/${KEY}`;
    const signed = resignAssetUrl(sign, raw);
    assert.ok(signed!.startsWith("https://"));
    assert.match(signed!, /Signature=/);
    assert.equal(resignAssetUrl(sign, raw), signed); // 走缓存，稳定
  } finally {
    mock.timers.reset();
  }
});
