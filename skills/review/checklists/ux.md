# UX checklist

- Uses the project's design system pieces and tokens; no ad hoc colors, spacing or components.
- Every state exists and looks right: loading, empty (with a useful next action), error with retry, no permission, and refetch that keeps data on screen.
- Forms: inline errors, values kept after a failure, no double submit, and it closes only on success; destructive actions confirm.
- Works on a phone (no horizontal scroll, tap targets) and in light and dark themes. Screenshots from the evidence prove it.
- Keyboard and screen reader: accessible names, focus visible and kept inside overlays, semantic controls.
- Copy is clear, in the product language, and puts the main action first; numbers, money and dates are formatted for the locale.
- The acceptance script walks the real journey; a journey test covers the main path.
