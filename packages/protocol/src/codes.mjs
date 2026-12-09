// Our own plain wording for the printer's reply codes we have actually met. Codes are facts; the words are ours.
// Unknown codes are shown as a number only.
export const CODES = {
  401: "paused",
  501: "resumed",
  502: "resumed",
  601: "stopped",
  607: "stopped",
  1301: "Insufficient resin: the printer's vat check failed (empty or nearly empty vat)",
  19001: "the printer refused the signed login",
};

export const codeText = (code) => (code != null && CODES[code] ? `(${CODES[code]})` : "");
