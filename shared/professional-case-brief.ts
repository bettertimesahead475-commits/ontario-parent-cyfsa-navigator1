/**
 * Lawyer Case Brief assembly for the read-only Cloudflare route. Pure: no I/O.
 * Ported from api/services/litigationWorkProduct.ts (generateCaseBrief). The caller supplies rows that were already
 * scoped to the matter, and to the reviewer's own professional reviews. Nothing here writes or exports.
 */
import { LEGAL_DISCLAIMER } from './legal-intelligence/engine';

export interface CaseBriefRows {
  matter: { id?: string; title?: string | null; created_at?: string | null } | null;
  entities: any[];
  events: any[];
  evidence: any[];
  claims: any[];
  relationships: any[];
  gaps: any[];
  legal: any[];
  reviews: any[];
  caseRequirements: any[];
  caseActions: any[];
  actionEvidenceLinks: any[];
}

export function buildProfessionalCaseBrief(matterId: string, rows: CaseBriefRows, generatedAt: string) {
  const { matter, entities, events, evidence, claims, relationships, gaps, legal, reviews, caseRequirements: caseReqs, caseActions: caseActionsList, actionEvidenceLinks: caseEvidenceLinks } = rows;
  const title = matter?.title || 'Unknown Matter';
  return {
    matterId,
    type: 'CASE_BRIEF',
    title: `Case Brief: ${title}`,
    status: 'GENERATED',
    createdAt: generatedAt,
    sourceSnapshot: { generatedAt, matterId },
    readOnly: true,
    disclaimer: LEGAL_DISCLAIMER,
    sections: {
      matterOverview: { title: matter?.title || 'No Title', createdAt: matter?.created_at },
      keyPeopleAndOrganizations: entities.map((e: any) => ({
        id: e.id, type: e.entity_type, name: e.display_name, reviewState: e.review_state,
        provenance: { matterId, canonicalId: e.id, type: 'ENTITY' },
      })),
      proceduralChronology: events.map((e: any) => ({
        id: e.id, description: e.description, dateText: e.date_original_text, datePrecision: e.date_precision,
        dateLowerBound: e.date_lower_bound, dateUpperBound: e.date_upper_bound, reviewState: e.review_state,
        provenance: { matterId, canonicalId: e.id, type: 'EVENT' },
      })),
      materialEvidence: evidence.map((e: any) => ({
        id: e.id,
        content: e.normalized_statement,
        exactQuote: (e.quote_verification === 'EXACT' || e.quote_verification === 'NORMALIZED_WHITESPACE') ? e.exact_quote : null,
        classification: e.classification || 'UNKNOWN',
        sourceDocumentId: e.document_id || null,
        sourceVersionId: e.document_version_id || null,
        pageNumber: e.page_number || null,
        reviewState: e.review_state,
        provenance: {
          matterId, canonicalId: e.id, type: 'EVIDENCE',
          sourceDocumentId: e.document_id || null, sourceVersionId: e.document_version_id || null, pageNumber: e.page_number || null,
        },
      })),
      materialClaims: claims.map((c: any) => ({
        id: c.id, claimText: c.claim_text, classification: c.classification || 'UNVERIFIED_CLAIM', reviewState: c.review_state,
        provenance: { matterId, canonicalId: c.id, type: 'CLAIM' },
      })),
      caseActions: caseReqs.map((r: any) => ({
        id: r.id,
        title: r.title,
        description: r.description || null,
        authorityType: r.authority_type,
        reviewState: r.review_state,
        completionState: r.completion_state,
        disputeState: r.dispute_state,
        disputeType: r.dispute_type || null,
        disputeNote: r.dispute_note || null,
        dueAt: r.due_at || null,
        provenanceType: r.provenance_type || null,
        sourceDocumentId: r.source_document_id || null,
        sourcePageNumber: r.source_page_number || null,
        sourceExactQuote: r.source_exact_quote || null,
        actions: caseActionsList.filter((a: any) => a.requirement_id === r.id).map((a: any) => ({
          id: a.id, title: a.title, status: a.status, dueAt: a.due_at || null,
        })),
        evidenceLinks: caseEvidenceLinks.filter((el: any) => el.requirement_id === r.id).map((el: any) => ({
          id: el.id, title: el.title, evidenceType: el.evidence_type, notes: el.notes || null,
        })),
        provenance: { matterId, canonicalId: r.id, type: 'CASE_REQUIREMENT' },
      })),
      corroborationRelationships: relationships
        .filter((r: any) => r.relationship_type === 'CORROBORATION' || r.relationship_type === 'SUPPORT')
        .map((r: any) => ({
          id: r.id, sourceClaimId: r.source_claim_id, targetClaimId: r.target_claim_id, relationshipType: r.relationship_type,
          provenance: { matterId, canonicalId: r.id, type: 'RELATIONSHIP' },
        })),
      potentialInconsistencies: relationships
        .filter((r: any) => r.relationship_type === 'CONTRADICTION' || r.relationship_type === 'INCONSISTENCY')
        .map((r: any) => ({
          id: r.id, sourceClaimId: r.source_claim_id, targetClaimId: r.target_claim_id, relationshipType: r.relationship_type,
          neutralDescription: 'Potential inconsistency requiring review.',
          provenance: { matterId, canonicalId: r.id, type: 'RELATIONSHIP' },
        })),
      evidenceGaps: gaps.map((g: any) => ({
        id: g.id, gapType: g.gap_type, description: g.description, provenance: { matterId, canonicalId: g.id, type: 'GAP' },
      })),
      potentialLegalRelevanceFlags: legal.map((l: any) => ({
        id: l.id, snapshotType: l.snapshot_type, content: l.content, provenance: { matterId, canonicalId: l.id, type: 'LEGAL' },
      })),
      professionalReview: reviews.map((r: any) => ({
        id: r.id, findingType: r.finding_type, findingId: r.finding_id, reviewState: r.review_state, reviewNote: r.review_note,
        reviewerAccountId: r.reviewer_account_id, provenance: { matterId, canonicalId: r.id, type: 'REVIEW' },
      })),
      sourceIndex: Array.from(new Set(evidence.map((e: any) => e.document_id).filter(Boolean))),
    },
  };
}
