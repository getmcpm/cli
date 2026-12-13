// Keep the command and its scope together within guard inspect's 256-character fix line.
export function muteGuidance(id: string): string {
  return `\`mcpm guard mute ${id}\` affects new sessions for all servers sharing this policy. Other findings can still block.`;
}

// These findings are emitted inline as well as described in the signature catalog.
export const TRUNCATION_GUIDANCE =
  "The inspection budget ran out. Review the unscanned content before trusting the frame. " +
  muteGuidance("guard-inspection-truncated");

export const HIDDEN_CHARS_GUIDANCE =
  "Invisible or control characters can hide tool metadata. Review the server's source. " +
  muteGuidance("hidden-chars-in-metadata");

export const TAG_GUIDANCE =
  "Review invisible Unicode tags. Guard excludes the England, Scotland and Wales emoji flags. " +
  muteGuidance("unicode-tag-concealment");

export const VARIATION_GUIDANCE =
  "Review repeated variation selectors. Guard detects the hidden sequence without decoding it. " +
  muteGuidance("variation-selector-concealment");
