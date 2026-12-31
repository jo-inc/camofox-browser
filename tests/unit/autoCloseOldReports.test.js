import { describe, expect, test } from '@jest/globals';

/**
 * Logic extracted from .github/workflows/auto-close-old-reports.yml
 * for unit testing triage decisions.
 */
function triageIssue({ body = '', labels = [] }) {
  const MIN_VERSION = [1, 10, 0];
  const comments = [];
  let action = 'keep_open';

  // Parse "- **version:** X.Y.Z" from issue body
  const match = body.match(/\*\*[Vv]ersion:\*\*\s*v?(\d+\.\d+\.\d+)/);
  if (!match) {
    action = 'close_no_version';
    comments.push('No version found');
    return { action, comments };
  }

  const parts = match[1].split('.').map(Number);
  let dominated = false;
  for (let i = 0; i < MIN_VERSION.length; i++) {
    if ((parts[i] || 0) > MIN_VERSION[i]) { dominated = false; break; }
    if ((parts[i] || 0) < MIN_VERSION[i]) { dominated = true; break; }
  }

  if (!dominated) {
    if (labels.includes('stuck')) {
      const tabMatch = body.match(/\*\*active tabs:\*\*\s*(\d+)/);
      if (tabMatch && parseInt(tabMatch[1], 10) === 0) {
        return { action: 'close_stuck_zero_tabs', comments: ['Closing — event loop stall with no active tabs'] };
      }
    }

    if (labels.includes('memory-leak')) {
      const growthMatch = body.match(/growth(?:Mb)?:\s*(\d+)/i) || body.match(/Native memory grew by\s*(\d+)MB/i);
      const growthMb = growthMatch ? parseInt(growthMatch[1], 10) : null;
      if (growthMb !== null && growthMb < 700) {
        return {
          action: 'close_below_threshold',
          growthMb,
          comments: [`Closing — native memory growth of ${growthMb}MB is below the 700MB alert threshold.`],
        };
      }

      const ctxMatch = body.match(/\*\*browser contexts:\*\*\s*(\d+)/);
      const tabMatch = body.match(/\*\*active tabs:\*\*\s*(\d+)/);
      const sessionsMatch = body.match(/"sessions":\s*(\d+)/);
      const isIdle = (ctxMatch && parseInt(ctxMatch[1], 10) === 0 && (!tabMatch || parseInt(tabMatch[1], 10) === 0)) ||
                     (sessionsMatch && parseInt(sessionsMatch[1], 10) === 0 && (!tabMatch || parseInt(tabMatch[1], 10) === 0));

      if (isIdle) {
        return { action: 'close_idle_self_healing', comments: ['Closing — native memory growth detected with no active sessions.'] };
      }
    }

    return { action: 'keep_open', comments: [] };
  }

  return {
    action: 'close_old_version',
    version: match[1],
    comments: [`Closing — reported from v${match[1]}, minimum supported is v${MIN_VERSION.join('.')}.`],
  };
}

describe('auto-close-old-reports triage workflow', () => {
  test('closes issue #10588 due to outdated version (v1.8.0 < v1.10.0)', () => {
    const issue10588Body = `
> Auto-reported by camofox-crash-reporter. All data is anonymized.

## Environment
- **version:** 1.8.0
- **node:** v22.22.2
- **platform:** darwin
- **uptime:** 1496 min

## Resources
- **node RSS:** 601 MB
- **node heap:** 279 / 292 MB
- **active handles:** 6

## Error
\`\`\`
Native memory grew by 204MB (baseline: 118MB, current: 322MB, high-water: 322MB)
\`\`\`
`;
    const result = triageIssue({ body: issue10588Body, labels: ['auto-report', 'memory-leak'] });
    expect(result.action).toBe('close_old_version');
    expect(result.version).toBe('1.8.0');
    expect(result.comments[0]).toContain('minimum supported is v1.10.0');
  });

  test('closes report if memory leak growth is below 700MB on modern version', () => {
    const body = `
## Environment
- **version:** 1.14.0
- **node:** v22.22.2
- **platform:** darwin

## Error
\`\`\`
Native memory grew by 250MB (baseline: 118MB, current: 368MB, high-water: 368MB)
\`\`\`
`;
    const result = triageIssue({ body, labels: ['auto-report', 'memory-leak'] });
    expect(result.action).toBe('close_below_threshold');
    expect(result.growthMb).toBe(250);
    expect(result.comments[0]).toContain('below the 700MB alert threshold');
  });

  test('closes 699MB growth and keeps 700MB growth open (threshold boundary)', () => {
    const makeBody = (growth) => `
## Environment
- **version:** 1.20.0

## Resources
- **browser contexts:** 2
- **active tabs:** 4

## Error
\`\`\`
Native memory grew by ${growth}MB
\`\`\`
`;
    const below = triageIssue({ body: makeBody(699), labels: ['auto-report', 'memory-leak'] });
    expect(below.action).toBe('close_below_threshold');
    expect(below.growthMb).toBe(699);
    const atThreshold = triageIssue({ body: makeBody(700), labels: ['auto-report', 'memory-leak'] });
    expect(atThreshold.action).toBe('keep_open');
  });

  test('closes report if sessions/contexts are 0 (idle self-healing handles it)', () => {
    const body = `
## Environment
- **version:** 1.14.0

## Resources
- **browser contexts:** 0
- **active tabs:** 0

## Error
\`\`\`
Native memory grew by 800MB
\`\`\`
`;
    const result = triageIssue({ body, labels: ['auto-report', 'memory-leak'] });
    expect(result.action).toBe('close_idle_self_healing');
  });

  test('keeps genuine unbounded leak on modern version with active sessions open', () => {
    const body = `
## Environment
- **version:** 1.14.0

## Resources
- **browser contexts:** 2
- **active tabs:** 4

## Error
\`\`\`
Native memory grew by 750MB
\`\`\`
`;
    const result = triageIssue({ body, labels: ['auto-report', 'memory-leak'] });
    expect(result.action).toBe('keep_open');
  });

  test('keeps likely-sleep issues open (label no longer produced)', () => {
    const body = `- **version:** 1.14.0`;
    const result = triageIssue({ body, labels: ['likely-sleep', 'auto-report'] });
    expect(result.action).toBe('keep_open');
  });

  test('closes stuck event loop when active tabs is 0', () => {
    const body = `
- **version:** 1.14.0
- **active tabs:** 0
`;
    const result = triageIssue({ body, labels: ['stuck', 'auto-report'] });
    expect(result.action).toBe('close_stuck_zero_tabs');
  });
});
