// Backslashes and adjacent quoted fragments can spell a command without a literal search name.
export const SEARCH_TRIGGER = /grep|find|\\|[a-z]["'][a-z"']/;
