// Put a container into its loading state.
export function loading(container, markup) {
  container.setAttribute('aria-busy', 'true');
  container.innerHTML = markup;
}
export const loaded = (container) => container.removeAttribute('aria-busy');
