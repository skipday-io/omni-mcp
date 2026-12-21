export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export function okText(text: string): ToolResult {
  return { content: [{ type: 'text', text }] };
}

export function okJson(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

export function errText(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}
