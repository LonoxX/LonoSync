export function startBlock(reviewPending: boolean, fromSettings: boolean) {
  if (reviewPending && !fromSettings) return 'notice.reviewOptions';
  return null;
}
