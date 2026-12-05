export class VerifierOutputLimitError extends Error {
  constructor(readonly retries: number) {
    super(retries === 0
      ? "Verifier model output limit: response was truncated before completion."
      : `Verifier model output limit: ${retries} small-step retries were truncated; no incomplete tool calls executed. Retry the failed module.`);
    this.name = "VerifierOutputLimitError";
  }
}
