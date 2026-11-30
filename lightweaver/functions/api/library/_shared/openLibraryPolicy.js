export function studioOpenLibraryEnabled(env) {
  return env?.STUDIO_OPEN_LIBRARY_ENABLED === 'true'
    && env?.STUDIO_PASSWORDLESS_AUTH_ENABLED === 'true'
    && env?.STUDIO_MANDALA_SIGN_IN_ENABLED === 'true';
}
