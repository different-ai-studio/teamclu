import type { EntryEvidence } from '../repository-contract.js';
import { projectOriginSecurity } from '../provisioning/app-runtime-info.js';

// Only configuration, never a business probe or proof of exclusive access.
export function projectEntryEvidence(
  {namespaceReserved, guardStatus}: Pick<EntryEvidence,'namespaceReserved'|'guardStatus'>,
  raw: unknown,
): EntryEvidence {
  const origin = projectOriginSecurity(raw);
  const fields = origin.driftFields;
  let originStatus = origin.status;
  if (originStatus === 'protected') {
    // FC managed domains use HTTP + JWT. The private trigger has no custom
    // domain and requires HTTPS. The adapter verifies its own route and JWT.
    if (fields.length || origin.internetUrlDisabled === false ||
        (origin.customDomainAuth === 'none' && origin.httpsOnly === false)) originStatus = 'drift';
    else if (!origin.internetUrlDisabled || origin.httpsOnly === null || origin.customDomainAuth === 'unknown' ||
      !Array.isArray((raw as {driftFields?:unknown})?.driftFields)) originStatus = 'unavailable';
  }
  const reasons: EntryEvidence['reasons'] = [];
  if (!namespaceReserved) reasons.push(namespaceReserved === null ? 'namespace_unknown' : 'namespace_unreserved');
  if (originStatus === 'unavailable') reasons.push('origin_unavailable');
  if (originStatus === 'legacy_unverified') reasons.push('legacy_origin');
  if (originStatus === 'drift') reasons.push('origin_drift');
  if (origin.internetUrlDisabled === false) reasons.push('public_url');
  if (fields.includes('extraHttpTriggers')) reasons.push('extra_trigger');
  if (fields.includes('customDomainAliases')) reasons.push('domain_alias');
  if (guardStatus === 'risk_accepted') reasons.push('risk_accepted');
  else if (guardStatus !== 'probe_passed') reasons.push('guard_unverified');
  return { namespaceReserved, originStatus, guardStatus, checkedAt:new Date().toISOString(), reasons };
}
