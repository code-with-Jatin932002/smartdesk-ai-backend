import { describe, expect, it } from 'vitest';
import {
  applyPriorityRules,
  calibratedConfidence,
  claimsResolution,
  escalationRules,
  filterSources,
  involvesCommandOrAccountChange,
  stripResolutionClaims,
  verifyEvidence,
  verifySignals,
} from '../../src/modules/ticket-ai/ticket-ai.guards.js';
import type { PrioritySignals } from '../../src/modules/ticket-ai/ticket-ai.schemas.js';

const signals = (s: Partial<PrioritySignals> = {}): PrioritySignals => ({
  businessImpact: 'medium',
  affectedUsers: 'single',
  serviceCriticality: 'medium',
  urgency: 'medium',
  securityIncident: false,
  ...s,
});

describe('evidence verification', () => {
  it('keeps only quotes present in the ticket (case/whitespace/quote-insensitive)', () => {
    const text = 'Since Monday  I CANNOT connect to the “VPN” from home.';
    expect(verifyEvidence(['cannot connect to the "vpn"', 'the server room is flooded', 'ok'], text)).toEqual({
      verified: ['cannot connect to the "vpn"'],
      rejected: ['the server room is flooded', 'ok'],
    });
  });
});

describe('signal verification', () => {
  it('downgrades unsupported organization-wide, multi-user and security claims', () => {
    expect(verifySignals(signals({ affectedUsers: 'organization' }), 'my laptop is slow', 'HARDWARE')).toEqual({
      signals: signals({ affectedUsers: 'unknown' }),
      warnings: ['unsupported_org_wide_impact'],
    });
    expect(verifySignals(signals({ affectedUsers: 'organization' }), 'my team cannot print', 'HARDWARE').signals.affectedUsers).toBe('team');
    expect(verifySignals(signals({ affectedUsers: 'organization' }), 'Nobody in the company can log in', 'ACCESS_MANAGEMENT').warnings).toEqual([]);
    expect(verifySignals(signals({ securityIncident: true }), 'printer jam', 'HARDWARE').signals.securityIncident).toBe(false);
    expect(verifySignals(signals({ securityIncident: true }), 'I clicked a phishing link', 'EMAIL').signals.securityIncident).toBe(true);
    expect(verifySignals(signals({ securityIncident: true }), 'odd popup', 'SECURITY').signals.securityIncident).toBe(true);
  });
});

describe('priority business rules', () => {
  it('floors security and org-wide incidents at HIGH', () => {
    expect(applyPriorityRules('LOW', signals({ securityIncident: true })).priority).toBe('HIGH');
    expect(applyPriorityRules('MEDIUM', signals({ affectedUsers: 'organization' })).priority).toBe('HIGH');
    expect(applyPriorityRules('CRITICAL', signals({ securityIncident: true })).priority).toBe('CRITICAL');
  });

  it('CRITICAL needs org-wide impact, a critical service or a security incident', () => {
    const r = applyPriorityRules('CRITICAL', signals({ businessImpact: 'high' }));
    expect(r.priority).toBe('HIGH');
    expect(r.adjustments).toHaveLength(1);
    expect(applyPriorityRules('CRITICAL', signals({ serviceCriticality: 'critical' })).priority).toBe('CRITICAL');
  });

  it('single-user issues without impact/urgency are at most MEDIUM', () => {
    expect(applyPriorityRules('HIGH', signals()).priority).toBe('MEDIUM');
    expect(applyPriorityRules('HIGH', signals({ urgency: 'high' })).priority).toBe('HIGH');
    expect(applyPriorityRules('CRITICAL', signals()).adjustments).toHaveLength(2);
    expect(applyPriorityRules('LOW', signals()).adjustments).toEqual([]);
  });

  it('caps confidence without verified evidence', () => {
    expect(calibratedConfidence(0.95, 0, 0)).toBe(0.3);
    expect(calibratedConfidence(0.95, 2, 1)).toBe(0.6);
    expect(calibratedConfidence(0.95, 2, 0)).toBe(0.95);
  });
});

describe('resolution claims', () => {
  it('detects and strips claims that the issue is resolved', () => {
    expect(claimsResolution('Your issue has been resolved.')).toBe(true);
    expect(claimsResolution('The VPN is now fixed!')).toBe(true);
    expect(claimsResolution('Once this is resolved we will close the ticket.')).toBe(false);
    expect(claimsResolution('Please try again and tell us if it works.')).toBe(false);
    expect(stripResolutionClaims('Hi. Your problem has been successfully fixed. Please try again.')).toBe('Hi. Please try again.');
  });
});

describe('other safeguards', () => {
  it('flags commands and account changes for agent verification', () => {
    expect(involvesCommandOrAccountChange('Run `ipconfig /flushdns`')).toBe(true);
    expect(involvesCommandOrAccountChange('Reset the password in AD')).toBe(true);
    expect(involvesCommandOrAccountChange('Ask the user to restart the laptop')).toBe(false);
  });

  it('accepts only supplied source ids', () => {
    expect(filterSources(['K1', 'k1', ' T2 ', 'S9', 'K3'], new Set(['K1', 'T2']))).toEqual(['K1', 'T2']);
  });

  it('adds deterministic escalation triggers', () => {
    expect(escalationRules({ reopenCount: 0, slaBreached: false, priority: 'HIGH', assigned: true })).toEqual([]);
    expect(escalationRules({ reopenCount: 3, slaBreached: true, priority: 'CRITICAL', assigned: false })).toHaveLength(3);
  });
});
