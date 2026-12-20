const rootKey = Symbol.for('cordis.root');

export function hostRoot(ctx) {
  return ctx?.[rootKey] ?? ctx?.root ?? ctx;
}
