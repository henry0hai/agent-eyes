/**
 * AI Module Exports
 * Re-exports all AI-related types and classes
 */

export { OllamaClient, type OllamaGenerateOptions, type OllamaGenerateResponse } from "./ollama-client.js";
export {
  WorkflowOrchestrator,
  type WorkflowState,
  type WorkflowAction,
  type WorkflowRequest,
} from "./workflow-orchestrator.js";
export {
  extractFieldsFromDomWithLlm,
  reconcileCandidatesWithLlm,
  runConsensusExtraction,
  computeDomFingerprint,
  createDomFingerprintCache,
  computeFieldSpecificHighConfidence,
  type ExtractionField,
  type ExtractionCandidate,
  type DomExtractionResult,
  type ReconciliationResult,
  type EnrichedExtractionResult,
  type ConsensusVoteResult,
  type DomFingerprintCache,
  type ConsensusExtractionInput,
} from "../dom/llm-dom-extractor.js";
export {
  evaluateRunHeuristic,
  evaluateRunLlm,
  isLikelyArticleUrl,
  parseNumberedItemsWithUrl,
  normalizeUrlForDistinctness,
  type HeuristicEvalReport,
  type LlmEvalReport,
  type HeuristicEvalInput,
  type LlmEvalInput,
  type ParsedAnswerItem,
} from "./run-evaluator.js";
export {
  appendRunLog,
  readTodayRunLog,
  getRunsDir,
  type RunLogEntry,
} from "./run-log.js";
export {
  validateItemsWithLlm,
  type ItemValidatorInput,
  type ItemValidationResult,
  type ValidableItem,
} from "./item-validator.js";
