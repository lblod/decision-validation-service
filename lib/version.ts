import { readFileSync } from 'node:fs';

/* The version in this service's own package.json. The build check below
   compares the configured tag against it, so a typo or a forgotten tag bump is
   caught when the service starts (the image fails to boot) rather than
   silently writing reports under a tag that does not exist. Read relative to
   this file, so it works both from source and from the template's build
   directory. */
export const PACKAGE_VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version as string;

/* The tag this build is deployed as, e.g. "0.0.1" for
   decision-validation-service:0.0.1. It is part of SERVICE_URI, so it shows
   which build wrote a report. Defaults to the package version, which makes a
   development checkout work without setting it. */
export const SERVICE_TAG = process.env.SERVICE_TAG ?? PACKAGE_VERSION;

if (SERVICE_TAG !== PACKAGE_VERSION) {
  throw new Error(
    `SERVICE_TAG "${SERVICE_TAG}" does not match the package version ` +
      `"${PACKAGE_VERSION}": the tag must be the version the image is built as.`,
  );
}
