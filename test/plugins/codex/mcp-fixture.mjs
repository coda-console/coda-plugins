import { assertModelTools } from '../../helpers/codex-responses.mjs';

export const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

export function assertNativeMcpTools(requests, expected) {
  const resources = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'];
  for (const request of requests) {
    const meta = [
      ...(request.body.tools?.length ? resources.map(tool => 'function:' + tool) : []),
      ...(request.body.input.some(item => item.type === 'additional_tools')
        ? ['namespace:functions', ...resources.map(tool => 'functions.' + tool)] : []),
    ];
    assertModelTools([request], expected.length ? [...expected, ...meta] : []);
  }
}
