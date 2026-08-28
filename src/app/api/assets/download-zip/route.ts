import { NextResponse } from "next/server";
import { Readable } from "stream";
import { getOss, isOwnAssetKey } from "@/lib/oss";
import { getCurrentUser } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 单次打包数量上限 */
const MAX_KEYS = 50;

/* —— 最小流式 ZIP（store 模式）——
 * 不引第三方库：local file header 置 flag bit3（data descriptor，CRC/尺寸后置），
 * 文件字节边下边算 CRC32（查表法），不为拿 CRC/尺寸把大文件整读内存；
 * flag bit11 标记文件名 UTF-8。Windows 资源管理器 / macOS 归档工具均支持。
 * 限制：单 entry < 4GB（资产远小于此，未实现 ZIP64）。 */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32Update(crc: number, buf: Buffer): number {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** DOS 时间/日期字段 */
function dosDateTime(d: Date): [number, number] {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date =
    (((d.getFullYear() - 1980) & 0x7f) << 9) |
    ((d.getMonth() + 1) << 5) |
    d.getDate();
  return [time, date];
}

interface CentralMeta {
  name: Buffer;
  crc: number;
  size: number;
  offset: number;
  time: number;
  date: number;
}

/** 逐 entry 产出 zip 字节流：本地头 → 文件字节（边下边算 CRC）→ data descriptor，最后中央目录 + EOCD */
async function* zipStream(keys: string[]): AsyncGenerator<Buffer, void> {
  const central: CentralMeta[] = [];
  const usedNames = new Map<string, number>(); // 同名冲突计数（小写归一）
  let offset = 0;
  const emit = (b: Buffer): Buffer => {
    offset += b.length;
    return b;
  };

  for (const key of keys) {
    // entry 文件名取 key 末段（上传素材含原名，生成产物为随机码名）；同名加 -1/-2 后缀
    const rawName = key.split("/").pop() ?? key;
    const dup = usedNames.get(rawName.toLowerCase()) ?? 0;
    usedNames.set(rawName.toLowerCase(), dup + 1);
    let entryName = rawName;
    if (dup > 0) {
      const dot = rawName.lastIndexOf(".");
      entryName =
        dot > 0
          ? `${rawName.slice(0, dot)}-${dup}${rawName.slice(dot)}`
          : `${rawName}-${dup}`;
    }
    const nameBuf = Buffer.from(entryName, "utf8");

    // 对象拉取失败：跳过该 entry 继续打包（不让单个坏对象毁掉整包）
    let res;
    try {
      res = await getOss().getStream(key);
    } catch {
      continue;
    }

    const [time, date] = dosDateTime(new Date());
    const entryOffset = offset;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header 签名
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0808, 6); // flags: bit3 data descriptor + bit11 UTF-8
    local.writeUInt16LE(0, 8); // method: store（图片/视频/音频压不动）
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    // crc/compSize/uncompSize 全 0（随 data descriptor 后置）
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra len
    yield emit(local);
    yield emit(nameBuf);

    let crc = 0;
    let size = 0;
    try {
      for await (const chunk of res.stream as AsyncIterable<Buffer>) {
        crc = crc32Update(crc, chunk);
        size += chunk.length;
        yield emit(chunk);
      }
    } catch {
      // 拉流中途失败：已发出的半个 entry 无法修复，整包终止（客户端表现为下载失败，重试即可）
      throw new Error(`打包中途失败：${entryName}`);
    }

    const desc = Buffer.alloc(16);
    desc.writeUInt32LE(0x08074b50, 0); // data descriptor 签名
    desc.writeUInt32LE(crc, 4);
    desc.writeUInt32LE(size, 8);
    desc.writeUInt32LE(size, 12);
    yield emit(desc);

    central.push({ name: nameBuf, crc, size, offset: entryOffset, time, date });
  }

  // 中央目录
  const cdStart = offset;
  for (const e of central) {
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); // central directory 签名
    c.writeUInt16LE(20, 4); // version made by
    c.writeUInt16LE(20, 6); // version needed
    c.writeUInt16LE(0x0808, 8); // 与本地头一致
    c.writeUInt16LE(0, 10);
    c.writeUInt16LE(e.time, 12);
    c.writeUInt16LE(e.date, 14);
    c.writeUInt32LE(e.crc, 16);
    c.writeUInt32LE(e.size, 20);
    c.writeUInt32LE(e.size, 24);
    c.writeUInt16LE(e.name.length, 28);
    // extra/comment/起始盘/内部属性 全 0
    c.writeUInt32LE(0, 38); // 外部属性
    c.writeUInt32LE(e.offset, 42); // 本地头偏移
    yield emit(c);
    yield emit(e.name);
  }
  const cdSize = offset - cdStart;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD 签名
  eocd.writeUInt16LE(central.length, 8);
  eocd.writeUInt16LE(central.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdStart, 16);
  yield emit(eocd);
}

/**
 * POST /api/assets/download-zip — body {keys: string[], name?}（JSON 或 form-urlencoded）。
 * 流式打包本人资产为 zip 下载；每个 key 过 isOwnAssetKey，任一不过整体 400；上限 50 个。
 * 前端用隐藏 iframe 表单 POST（form-urlencoded）：zip 可能上百 MB，fetch blob 会整读进 JS 内存。
 */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "未登录" }, { status: 401 });

  let keys: unknown;
  let name: unknown;
  const ct = request.headers.get("content-type") ?? "";
  if (ct.includes("application/json")) {
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body) {
      return NextResponse.json({ error: "请求体必须是 JSON" }, { status: 400 });
    }
    keys = body.keys;
    name = body.name;
  } else {
    const form = await request.formData().catch(() => null);
    if (!form) {
      return NextResponse.json(
        { error: "请求必须是 JSON 或表单" },
        { status: 400 }
      );
    }
    try {
      keys = JSON.parse(String(form.get("keys") ?? "[]"));
    } catch {
      keys = [];
    }
    name = form.get("name");
  }

  if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_KEYS) {
    return NextResponse.json(
      { error: `keys 需为 1-${MAX_KEYS} 个资产 key` },
      { status: 400 }
    );
  }
  for (const k of keys) {
    if (!isOwnAssetKey(k, user.id)) {
      return NextResponse.json(
        { error: `非法的资产 key：${String(k)}` },
        { status: 400 }
      );
    }
  }

  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  let filename =
    typeof name === "string" && name.trim()
      ? name.trim()
      : `assets-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.zip`;
  filename = filename.replace(/[/\\?#%]/g, "_").slice(0, 128);
  if (!filename.toLowerCase().endsWith(".zip")) filename += ".zip";

  const nodeStream = Readable.from(zipStream(keys as string[]));
  return new NextResponse(Readable.toWeb(nodeStream) as ReadableStream, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Cache-Control": "no-store",
    },
  });
}
