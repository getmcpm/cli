// Fixed before capture. These are expected findings, aggregate actions and client outcomes.
export const cases = {
  first:     { content: 'none', drift: 'none', combined: 'pass', client: 'forward' },
  unchanged: { content: 'none', drift: 'none', combined: 'pass', client: 'forward' },
  wording:   { content: 'none', drift: 'schema-drift-cosmetic', combined: 'warn', client: 'forward' },
  schema:    { content: 'none', drift: 'schema-drift', combined: 'block', client: 'error' },
  restart:   { content: 'none', drift: 'schema-drift', combined: 'block', client: 'error' },
  reset:     { content: 'none', drift: 'none', combined: 'pass', client: 'forward' },
  combined:  { content: 'owasp-mcp-1-tool-description-injection', drift: 'schema-drift', combined: 'block', client: 'error' },
};
