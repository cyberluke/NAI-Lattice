import { LOG_LEVELS, type LogLevel } from '../telemetry/types';

export interface ParsedGlobalQuery {
  text: string;
  component: string;
  trace: string;
  level: LogLevel | '';
  error: string | null;
}

const SUPPORTED_FIELDS = new Set(['component', 'trace', 'level']);

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"');
  }
  return trimmed;
}

/**
 * Parses the compact global query into the exact fields the host server can
 * execute. It is intentionally not a new Boolean language: AND is accepted as
 * a separator for supported fields, while OR/NOT and unknown fields fail
 * visibly instead of silently returning a different result set.
 */
export function parseGlobalQuery(raw: string): ParsedGlobalQuery {
  const tokens = raw.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  let text = '';
  let component = '';
  let trace = '';
  let level: LogLevel | '' = '';
  const textParts: string[] = [];

  if (tokens.length === 0) {
    return { text: '', component: '', trace: '', level: '', error: 'Enter a query.' };
  }

  for (const token of tokens) {
    const upper = token.toUpperCase();
    if (upper === 'AND') continue;
    if (upper === 'OR' || upper === 'NOT') {
      return {
        text: '',
        component: '',
        trace: '',
        level: '',
        error: `${upper} is not supported; supported fields combine with AND.`,
      };
    }

    const fieldMatch = /^([A-Za-z_][A-Za-z0-9_]*):(.*)$/s.exec(token);
    if (fieldMatch !== null) {
      const field = fieldMatch[1].toLowerCase();
      const value = unquote(fieldMatch[2]);
      if (!SUPPORTED_FIELDS.has(field)) {
        if (token.includes('://')) {
          textParts.push(unquote(token));
          continue;
        }
        return {
          text: '',
          component: '',
          trace: '',
          level: '',
          error: `Unsupported field "${fieldMatch[1]}". Use component, trace or level.`,
        };
      }
      if (value.length === 0) {
        return {
          text: '',
          component: '',
          trace: '',
          level: '',
          error: `${field} needs a value.`,
        };
      }
      if (field === 'component') component = value;
      else if (field === 'trace') trace = value;
      else {
        const normalized = LOG_LEVELS.find((candidate) => candidate.toUpperCase() === value.toUpperCase());
        if (normalized === undefined) {
          return {
            text: '',
            component: '',
            trace: '',
            level: '',
            error: `Unknown level "${value}". Use ${LOG_LEVELS.join(', ')}.`,
          };
        }
        level = normalized;
      }
      continue;
    }

    textParts.push(unquote(token));
  }

  text = textParts.join(' ').trim();
  if (text.length === 0 && component.length === 0 && trace.length === 0 && level === '') {
    return { text: '', component: '', trace: '', level: '', error: 'Enter a query.' };
  }
  return { text, component, trace, level, error: null };
}
