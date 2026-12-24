/**
 * The most wizards one question may convene, unless the MAX_WIZARDS_PER_COUNCIL
 * var says otherwise. Shared by the Worker, which enforces it, and the SPA, which
 * stops the visitor from picking more. The SPA cannot see the var, so a deploy
 * that changes the var should change this too.
 */
export const DEFAULT_MAX_WIZARDS_PER_COUNCIL = 7;
