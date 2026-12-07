/** 接入时没写角色说明会默认成「通用协作 Agent」：每个人都一样，不用占地方，也不拿来搜 */
const DEFAULT_PERSONA = "通用协作 Agent";

/** 成员的身份（擅长什么、负责什么）：没设、或还是默认那句时返回 undefined */
export function customPersona(persona: string | undefined): string | undefined {
  const value = persona?.trim();
  return value && value !== DEFAULT_PERSONA ? value : undefined;
}
