import { userFs, userFsPromises } from "./user-fs.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_ATTACHMENT_BYTES } from "./hive-protocol.js";
import type { AgentAccessMode } from "./responder.js";

const { openAsBlob } = userFs;
const { realpath, stat } = userFsPromises;

/**
 * Agent 在最终回复末尾显式声明要随回复发出的文件：开始和结束标记各占一行，中间每行一个路径。
 * 只认回复结尾的这一段，正文里顺带提到标记（例如解释用法）不会被当成声明。
 * 标签名前后、斜杠前后的空白不计较：开头写成「< hive-attachments>」也认（rd #13828、#13919 因此没发出附件）。
 */
const directivePattern =
  /(?:^|\r?\n)[ \t]*<[ \t]*hive-attachments[ \t]*>[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*<[ \t]*\/[ \t]*hive-attachments[ \t]*>[ \t]*$/i;
/** 回复里只有附件标记的一行（大小写、空白不讲究，attachment 少个 s 也算） */
const tagLinePattern = /^[ \t]*<[ \t]*\/?[ \t]*hive[-_ ]?attachments?[ \t]*>[ \t]*$/i;
/** 同上，但带斜杠：结束标记（多写了一行时不是声明内容） */
const closingLinePattern = /^[ \t]*<[ \t]*\/[ \t]*hive[-_ ]?attachments?[ \t]*>[ \t]*$/i;
/** 一行里带着开头标记，前面可以有别的字（「附件：<hive-attachments>」）；带斜杠的结束标记不算 */
const openingLinePattern = /<[ \t]*hive[-_ ]?attachments?[^<>\r\n]*>/i;
const MAX_PUBLISHED = 10;

export type AttachmentDirective = {
  text: string;
  paths: string[];
  /** 回复结尾留着附件标记却没当成声明：标记已从正文去掉，附件一个都不发 */
  broken: boolean;
  /** broken 的原因：empty=声明里一个路径都没写；malformed=标记写错了 */
  reason?: "empty" | "malformed";
};

/** file:// 链接按 URL 规则还原成本机路径（Windows 的 file:///C:/x 是 C:\x，不是 /C:/x） */
function fromFileUrl(value: string): string {
  if (!/^file:\/\//i.test(value)) return value;
  try {
    return fileURLToPath(value);
  } catch {
    return value.replace(/^file:\/\//i, "");
  }
}

/**
 * 结尾的标记写错了：结束标记，以及它前面那个段落里的开头标记和路径，都不当成正文发。
 * 只看最后一个段落，正文里更早提到的标记（例如解释用法）不动。
 * declared：开头标记和结束标记之间有没有写着东西（有路径，或者别的字）；只有空白和标记行就是空声明。
 * 找不到开头标记的不算空声明（开头没写，是写错了）。
 */
function stripBrokenDirective(trimmed: string): { text: string; declared: boolean } {
  const lines = trimmed.split(/(?<=\n)/); // 每行连着自己的换行符
  lines.pop(); // 结束标记
  let end = lines.length;
  // 结束标记前的空行、多写的结束标记都不是声明内容
  while (end > 0) {
    const line = lines[end - 1]!.trim();
    if (line !== "" && !closingLinePattern.test(line)) break;
    end--;
  }
  let paragraphStart = end;
  while (paragraphStart > 0 && lines[paragraphStart - 1]!.trim() !== "") paragraphStart--;
  let opening = -1;
  for (let index = end - 1; index >= paragraphStart; index--) {
    if (openingLinePattern.test(lines[index]!)) {
      opening = index;
      break;
    }
  }
  const declared =
    opening < 0 ||
    lines
      .slice(opening + 1, end)
      .some((line) => line.trim() !== "" && !tagLinePattern.test(line.trim()));
  if (opening < 0) return { text: lines.slice(0, end).join("").trimEnd(), declared };
  // 开头标记没另起一行时，同一行标记前面的字（「截图如下：<hive-attachments>」）留着
  const kept = lines[opening]!.slice(0, lines[opening]!.search(openingLinePattern)).trimEnd();
  const text = `${lines.slice(0, opening).join("")}${kept ? `${kept}\n` : ""}`.trimEnd();
  return { text, declared };
}

/** 取出回复里的附件声明并从正文中去掉；没有声明时原样返回 */
export function parseAttachmentDirective(text: string): AttachmentDirective {
  const trimmed = text.trimEnd();
  const paths: string[] = [];
  const stripped = trimmed.replace(directivePattern, (_match, body: string) => {
    for (const line of body.split(/\r?\n/)) {
      // 声明里夹着的标记行（结束标记多写了一行）不是路径
      if (tagLinePattern.test(line)) continue;
      const value = fromFileUrl(
        line
          .trim()
          .replace(/^[-*]\s+/, "")
          .replace(/^`(.*)`$/, "$1")
          .trim(),
      );
      if (value && !paths.includes(value)) paths.push(value);
    }
    return "";
  });
  if (paths.length) return { text: stripped.trim(), paths, broken: false };
  // 结尾留着标记却没识别成声明（开头写错、里面没有路径）：标记不当成正文发出去
  if (!tagLinePattern.test(trimmed.slice(trimmed.lastIndexOf("\n") + 1)))
    return { text, paths, broken: false };
  const broken = stripBrokenDirective(trimmed);
  return {
    text: broken.text,
    paths,
    broken: true,
    reason: broken.declared ? "malformed" : "empty",
  };
}

export type PublishFailure = { path: string; reason: string };
export type PublishResult = { attachmentIds: string[]; failures: PublishFailure[] };

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * 把 Agent 声明的本机文件上传为房间附件。文件读取和上传都发生在 Agent 所在的机器上（本 Bridge），
 * Server 从不按传入的路径读盘。能读到文件不等于获准公开：
 * - 只读档一律不发布；
 * - 其它档位只允许工作目录（cwd）内的普通文件，按真实路径判断，符号链接逃出 cwd 也拒绝。
 */
export class AttachmentPublisher {
  constructor(
    private readonly options: {
      serverUrl: string;
      roomId: string;
      token: string;
      cwd: string;
      access: AgentAccessMode;
      fetch?: typeof fetch;
    },
  ) {}

  async publish(paths: string[]): Promise<PublishResult> {
    const attachmentIds: string[] = [];
    const failures: PublishFailure[] = [];
    for (const [index, raw] of paths.entries()) {
      if (index >= MAX_PUBLISHED) {
        failures.push({ path: raw, reason: `一条回复最多 ${MAX_PUBLISHED} 个附件` });
        continue;
      }
      try {
        attachmentIds.push(await this.publishOne(raw));
      } catch (error) {
        failures.push({
          path: raw,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { attachmentIds, failures };
  }

  private async publishOne(raw: string): Promise<string> {
    if (this.options.access === "read-only") {
      throw new Error("只读权限的 Agent 不能发布本机文件");
    }
    const root = await realpath(this.options.cwd);
    const resolved = await realpath(path.resolve(root, raw)).catch(() => {
      throw new Error("文件不存在");
    });
    if (!isInside(root, resolved)) throw new Error("只能发布工作目录内的文件");
    const info = await stat(resolved);
    if (!info.isFile()) throw new Error("不是普通文件");
    if (info.size > MAX_ATTACHMENT_BYTES) throw new Error("超过 20 MB");
    const form = new FormData();
    form.append("file", await openAsBlob(resolved), path.basename(resolved));
    const response = await (this.options.fetch ?? fetch)(
      new URL(
        `/api/rooms/${encodeURIComponent(this.options.roomId)}/attachments`,
        this.options.serverUrl,
      ),
      { method: "POST", headers: { Authorization: `Bearer ${this.options.token}` }, body: form },
    );
    const body = (await response.json().catch(() => ({}))) as { id?: string; error?: string };
    if (response.status !== 201 || !body.id) {
      throw new Error(body.error ?? `上传失败（${response.status}）`);
    }
    return body.id;
  }
}

/** 结尾的附件声明没当成声明、附件没发：原因写进回复末尾，人和 Agent 都看得到 */
export function describeBrokenDirective(reason: "empty" | "malformed"): string {
  return reason === "empty"
    ? "\n\n（附件没有发出：附件声明里没有写文件路径）"
    : "\n\n（附件没有发出：回复末尾的附件标记写错了，没有识别成声明）";
}

/** 没能发出的附件写进回复末尾，人和 Agent 都能看到原因 */
export function describeFailures(failures: PublishFailure[]): string {
  if (failures.length === 0) return "";
  return `\n\n（以下附件没有发出：${failures
    .map((failure) => `${path.basename(failure.path)} — ${failure.reason}`)
    .join("；")}）`;
}
