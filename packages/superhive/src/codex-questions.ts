import { z } from "zod";
import type { AgentReplyInput, HumanQuestion } from "./responder.js";
import { redactTrace } from "./trace.js";

type Ask = NonNullable<AgentReplyInput["askHuman"]>;

// 提问和回答都会出现在房间。不能用普通输入框代收秘密，不能把截断后无法区分的选项交给人选。
function sensitive(value: string) {
  // 字段名也常用 loginPin、one_time_code，标题还可能是全角文字。只归一化检查，不改变原文。
  const text = value
    .normalize("NFKC")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase();
  if (/(?:^|[^a-z])(?:pin|otp|totp|hotp|2fa|mfa|pwd)(?:$|[^a-z])/.test(text)) return true;
  const compact = text.replace(/[^\p{L}\p{N}]+/gu, "");
  return (
    /pass(?:w(?:or)?d|phrase|code|key)|secret|credential|apikey|privatekey|token/.test(compact) ||
    /(?:login|security|account|card|payment|verification)pin|pincode/.test(compact) ||
    /(?:onetime|verification|security|recovery|backup|login|authentication|auth|sms|confirmation|access)code/.test(
      compact,
    ) ||
    /密[码碼钥鑰]|口令|令牌|(?:[验驗][证證]|校[验驗]|安全|短[信訊]|[动動][态態]|[认認][证證]|授[权權]|登[录錄]|[备備]用|一次性)[码碼]/.test(
      compact,
    )
  );
}
const visible = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(
      (s) =>
        s === s.trim() &&
        !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s) &&
        !sensitive(s) &&
        redactTrace(s, "") === s,
    );
const key = visible(120).refine((s) => !["__proto__", "prototype", "constructor"].includes(s));
const label = visible(64);
const other = "自填答案";
const skip = "跳过此项";
const distinct = (labels: string[]) =>
  new Set(labels.map((s) => s.replace(/\s+/g, " "))).size === labels.length;

const questionsSchema = z
  .array(
    z
      .object({
        id: key,
        header: visible(200).or(z.literal("")).optional(),
        question: visible(1000),
        isSecret: z.literal(false).optional(),
        isOther: z.boolean().optional(),
        options: z
          .array(z.object({ label, description: visible(1000).or(z.literal("")).optional() }))
          .min(1)
          .max(10)
          .nullish(),
      })
      .strict(),
  )
  .min(1)
  .max(3);

export async function codexUserInput(questions: unknown, ask: Ask, signal: AbortSignal) {
  const parsed = questionsSchema.safeParse(questions);
  if (!parsed.success || !distinct(parsed.data.map((q) => q.id))) return;
  const prompts: HumanQuestion[] = [];
  for (const q of parsed.data) {
    const choices = q.options?.map((o) => o.label);
    if (choices && q.isOther) choices.push(other);
    if (choices && (choices.length < 2 || choices.length > 10 || !distinct(choices))) return;
    const detail = [
      q.header,
      ...(q.options ?? []).map((o) => o.description && `${o.label} — ${o.description}`),
    ]
      .filter(Boolean)
      .join("\n");
    if (detail.length > 4000) return;
    prompts.push({
      tool: "Codex",
      summary: q.question,
      signal,
      ...(detail ? { detail } : {}),
      ...(choices ? { choices } : {}),
    });
  }
  const answers: [string, { answers: string[] }][] = [];
  for (const [index, prompt] of prompts.entries()) {
    if (signal.aborted) return;
    const question = parsed.data[index]!;
    let answer = await ask(prompt);
    if (signal.aborted || !answer || (prompt.choices && !prompt.choices.includes(answer))) return;
    if (question.isOther && prompt.choices && answer === other)
      answer = await ask({ tool: prompt.tool, summary: prompt.summary, signal });
    if (!answer?.trim() || signal.aborted) return;
    answers.push([question.id, { answers: [answer] }]);
  }
  return { answers: Object.fromEntries(answers) };
}

const metadata = {
  title: visible(200).optional(),
  description: visible(1000).optional(),
};
const size = z.number().int().nonnegative();
const fieldSchema = z.discriminatedUnion("type", [
  z.object({ ...metadata, type: z.literal("boolean"), default: z.boolean().optional() }).strict(),
  z
    .object({
      ...metadata,
      type: z.enum(["integer", "number"]),
      minimum: z.number().optional(),
      maximum: z.number().optional(),
      default: z.number().optional(),
    })
    .strict(),
  z
    .object({
      ...metadata,
      type: z.literal("string"),
      minLength: size.optional(),
      maxLength: size.optional(),
      format: z.enum(["email", "uri", "date", "date-time"]).optional(),
      default: z.string().optional(),
      enum: z.array(label).min(1).max(10).optional(),
      enumNames: z.array(label).optional(),
      oneOf: z
        .array(z.object({ const: label, title: label }).strict())
        .min(1)
        .max(10)
        .optional(),
    })
    .strict(),
]);
const formSchema = z
  .object({
    $schema: z.string().optional(),
    type: z.literal("object"),
    properties: z.record(key, fieldSchema),
    required: z.array(key).optional(),
  })
  .strict();

const formats = {
  email: z.string().email(),
  uri: z.string().url(),
  date: z.string().date(),
  "date-time": z.string().datetime({ offset: true }),
};

type Field = z.infer<typeof fieldSchema>;
function fieldOptions(field: Field) {
  if (field.type === "boolean")
    return [
      { label: "是", value: true },
      { label: "否", value: false },
    ];
  if (field.type !== "string") return;
  const entries =
    field.oneOf ?? field.enum?.map((value, i) => ({ const: value, title: field.enumNames?.[i] }));
  return entries?.map(({ const: value, title }) => ({
    label: title && title !== value ? `${title}（${value}）` : value,
    value,
  }));
}

function parseField(field: Field, value: string | boolean) {
  if (field.type === "boolean") return typeof value === "boolean" ? value : undefined;
  if (typeof value !== "string") return;
  if (field.type === "string") {
    const length = Array.from(value).length;
    if (length < (field.minLength ?? 0) || length > (field.maxLength ?? Infinity)) return;
    if (field.format && !formats[field.format].safeParse(value).success) return;
    return value;
  }
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) return;
  const number = Number(value);
  if (!Number.isFinite(number) || (field.type === "integer" && !Number.isSafeInteger(number)))
    return;
  if (number < (field.minimum ?? -Infinity) || number > (field.maximum ?? Infinity)) return;
  return number;
}

/** 逐项复用已有的单选和文本提问，全部通过校验才回传。不会静默填入 MCP 给的默认值。 */
export async function codexElicitation(
  params: unknown,
  ask: Ask | undefined,
  approve: AgentReplyInput["requestApproval"],
  signal: AbortSignal,
) {
  const parsed = z
    .object({
      serverName: visible(60),
      message: visible(1000),
      mode: z.literal("form").optional(),
      requestedSchema: formSchema,
    })
    .safeParse(params);
  if (!parsed.success) return;
  const { serverName, message, requestedSchema: schema } = parsed.data;
  const tool = `mcp:${serverName}`;
  const fields = Object.entries(schema.properties);
  if (
    fields.length > 10 ||
    schema.required?.some((name) => !Object.hasOwn(schema.properties, name))
  )
    return;
  if (!fields.length) {
    if ((await approve?.({ tool, summary: message, signal })) !== true || signal.aborted) return;
    return { action: "accept", content: {}, _meta: null };
  }
  if (!ask) return;
  const entries: [string, string | boolean | number][] = [];
  for (const [name, field] of fields) {
    if (signal.aborted) return;
    if (
      field.type === "string" &&
      ((field.enum && field.oneOf) ||
        (field.enumNames && field.enumNames.length !== field.enum?.length))
    )
      return;
    const optional = !schema.required?.includes(name);
    const options = fieldOptions(field);
    const choices = options?.map((o) => o.label);
    if (optional && choices) choices.push(skip);
    if (
      choices &&
      (choices.length < 2 ||
        choices.length > 10 ||
        choices.some((c) => c.length > 64) ||
        !distinct(choices))
    )
      return;
    const fieldName = field.title && field.title !== name ? `${field.title}（${name}）` : name;
    const summary = fields.length === 1 ? message : fieldName;
    const hint =
      field.type === "number" || field.type === "integer"
        ? [
            field.type === "integer" ? "整数" : "数字",
            field.minimum !== undefined ? `至少 ${field.minimum}` : "",
            field.maximum !== undefined ? `至多 ${field.maximum}` : "",
          ]
            .filter(Boolean)
            .join("，")
        : field.type === "string"
          ? field.format
          : undefined;
    const detail = [
      fields.length === 1 ? fieldName : message,
      field.description,
      hint,
      optional && !choices ? `可选，不填请输入「${skip}」` : undefined,
    ]
      .filter(Boolean)
      .join("\n");
    const answer = await ask({ tool, summary, detail, signal, ...(choices ? { choices } : {}) });
    if (signal.aborted || !answer?.trim()) return;
    if (optional && answer === skip) continue;
    const raw = options ? options.find((o) => o.label === answer)?.value : answer;
    if (raw === undefined) return;
    const value = parseField(field, raw);
    if (value === undefined) return;
    entries.push([name, value]);
  }
  if (!entries.length) return;
  return { action: "accept", content: Object.fromEntries(entries), _meta: null };
}
