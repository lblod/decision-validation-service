import {
  fetchDocument,
  getBlueprintOfDocumentType,
  getExampleOfDocumentType,
  serializeRdfDataset,
  validatePublication,
} from '@lblod/lib-decision-validation';
import type {
  ProcessedProperty,
  ValidatedPublication,
  ValidatedProperty,
  ValidatedSubject,
  specificMaturityLevelReport,
} from '@lblod/lib-decision-validation/dist/types/index.js';
import { MaturityLevel } from '@lblod/lib-decision-validation/dist/types/index.js';
import type { Bindings } from '@comunica/types';
import { debug, error } from './log.js';
import type { DocumentType } from './resource';

if (typeof globalThis.fetch !== 'function') {
  throw new Error('global fetch is not available in this runtime');
}

export type ValidationError = {
  url: string;
  path: string;
  messages: string[];
  // The class the failing subject belongs to. A missing class is reported for
  // the class itself, so that is the class it carries.
  class?: string;
  // The shape the failing subject was validated against: the property shape's
  // URI for an error about a property, the subject's node shape otherwise.
  // Absent when the shape is a blank node or the error is about the report as
  // a whole (a maturity error, an undereferenced mandataris).
  shape?: string;
};

// A property shape the publication was validated against, described once so
// the minimized result's entries only need to name it.
export type MinimizedShape = {
  class: string;
  className: string;
  property: string;
  path: string;
  maturityLevel?: string;
};

// One valid occurrence: a property of a subject that has a value and passed.
export type MinimizedValid = {
  shape: string;
  url: string;
};

// One error occurrence. A property error names its shape; an error about a
// subject, a class or the publication as a whole names the class (and path)
// instead. url is absent when the error has no block in the validation tool.
// value is the offending value of an invalid property (a nested subject's URI
// for a subject), when the error is about a value rather than a count.
export type MinimizedError = {
  message: string;
  value?: string;
  url?: string;
  shape?: string;
  class?: string;
  path?: string;
  maturityLevel?: string;
};

// What is stored for a report: every valid and every failing occurrence, each
// with the fragment of its block in frontend-validation-tool, plus the shapes
// they refer to. It grows with the number of occurrences, not with the size of
// the publication's content.
export type MinimizedResult = {
  documentType: string;
  maturity: string | null;
  shapes: Record<string, MinimizedShape>;
  valid: MinimizedValid[];
  errors: MinimizedError[];
};

// The report the frontend consumes: the raw ValidatedPublication plus the
// flattened errors derived from it (mirrors frontend-validation-tool), and the
// minimized result that is stored. The SHACL report is only present when asked for, and
// then as Turtle text.
export type ValidationReport = {
  res: Omit<ValidatedPublication, 'shaclReport'> & { shaclReport?: string };
  errors: ValidationError[];
  minimizedResult: MinimizedResult;
};

const DOCUMENT_CLASS_URI = 'http://xmlns.com/foaf/0.1/Document';

/* Validates a publication against the shape of its document type.
   param:
   - document: the RDFa publication, parsed into Comunica bindings
   - documentType: the type whose shape to validate against
   - options.includeShapes: also return the SHACL report, as Turtle
   - options.includeExamples: keep the per-property example HTML
   - options.fetchTimeoutMs: how long the library's fetch of each LBLOD URI it
     dereferences to enrich the publication (bestuursorganen, bestuurseenheden)
     may take before it fails with a TimeoutError
   returns:
   - the same { res, errors } object the frontend builds, plus the minimized result
     that is stored
*/
export async function validateDocumentType(
  document: Bindings[],
  documentType: DocumentType,
  options: {
    includeShapes?: boolean;
    includeExamples?: boolean;
    fetchTimeoutMs?: number;
  } = {},
): Promise<ValidationReport> {
  const blueprint = await getBlueprintOfDocumentType(documentType);
  const example = getExampleOfDocumentType(documentType);
  const validated = await validatePublication(
    document,
    blueprint,
    example,
    undefined,
    {
      includeRdfReport: options.includeShapes,
      fetchTimeout: options.fetchTimeoutMs,
    },
  );
  const res = options.includeExamples ? validated : withoutExamples(validated);
  const { shaclReport, ...withoutShapes } = res;
  // res.send cannot serialise an rdf-ext dataset: it would emit the dataset's
  // internal indexes. Return its Turtle form instead when requested.
  const result = shaclReport
    ? { ...withoutShapes, shaclReport: await serializeRdfDataset(shaclReport) }
    : withoutShapes;
  const errors = buildErrors(res);
  const minimizedResult = minimizeResult(res, documentType);
  return { res: result, errors, minimizedResult };
}

/* Removes the example HTML from every property of every subject, recursing
   into nested subjects. The library attaches an example to each property, so
   they make up most of a report's size but only serve as a UI hint.
   param:
   - publication: a ValidatedPublication
   returns:
   - the publication without any property's example
*/
function withoutExamples(
  publication: ValidatedPublication,
): ValidatedPublication {
  const classes = publication.classes.map((collection) => ({
    ...collection,
    objects: collection.objects.map(withoutSubjectExamples),
  }));
  return { ...publication, classes };
}

function withoutSubjectExamples(subject: ValidatedSubject): ValidatedSubject {
  const properties = subject.properties.map((property) => {
    const { example: _example, ...rest } = property;
    if (!Array.isArray(rest.value) || typeof rest.value[0] !== 'object') {
      return rest;
    }
    const nested = rest.value as ValidatedSubject[];
    return { ...rest, value: nested.map(withoutSubjectExamples) };
  });
  return { ...subject, properties };
}

/* Downloads and parses a publication's RDFa. The library bounds the attempt
   with the timeout, including while the response body is read, and throws an
   error named TimeoutError when it expires; a publication that never answers
   would otherwise keep the fetch pending forever, and since only one run is
   allowed at a time, that would stop the cron and every delta too.
   param:
   - url: the URL prov:wasDerivedFrom pointed at
   - timeoutMs: how long the fetch may take before it is aborted
   returns:
   - the publication as Comunica bindings
   throws:
   - when the fetch fails or the timeout expires
*/
export async function fetchPublication(
  url: string,
  timeoutMs: number,
): Promise<Bindings[]> {
  return fetchDocument(url, undefined, { timeout: timeoutMs });
}

/* Downloads a publication, retrying a failed or timed-out fetch. Only fetching
   is retried; the caller validates the result.
   param:
   - url: the URL prov:wasDerivedFrom pointed at
   - options.maxAttempts: total number of attempts (at least 1)
   - options.intervalMs: wait before each retry
   - options.timeoutMs: how long one attempt may take
   returns:
   - the publication as Comunica bindings
   throws:
   - the last fetch error once every attempt failed
*/
export async function fetchPublicationWithRetry(
  url: string,
  options: { maxAttempts: number; intervalMs: number; timeoutMs: number },
): Promise<Bindings[]> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= options.maxAttempts; attempt++) {
    try {
      debug(`fetching ${url} (attempt ${attempt}/${options.maxAttempts})`);
      return await fetchPublication(url, options.timeoutMs);
    } catch (e) {
      lastError = e;
      error(
        `Fetching ${url} failed (attempt ${attempt}/${options.maxAttempts}):`,
        e instanceof Error ? e.message : e,
      );
      if (attempt < options.maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, options.intervalMs));
      }
    }
  }
  throw lastError;
}

/* Builds the report written for a publication that could not be fetched. The
   publication was never parsed, so there is nothing to minimize: the stored
   minimized result holds the fetch failure as its only error.
   param:
   - publicationUrl: the URL prov:wasDerivedFrom pointed at
   - error: the last fetch error
   - documentType: the type the publication would have been validated as
   returns:
   - { res, errors, minimizedResult } with the fetch failure as the only error
*/
export function buildFetchFailureReport(
  publicationUrl: string,
  error: unknown,
  documentType: DocumentType,
): ValidationReport {
  const message = `Failed to fetch the publication: ${
    error instanceof Error ? error.message : String(error)
  }`;
  return {
    res: {
      classes: [],
      maturity: MaturityLevel.Niveau0,
    },
    errors: [{ url: '', path: publicationUrl, messages: [message] }],
    minimizedResult: {
      documentType,
      maturity: null,
      shapes: {},
      valid: [],
      errors: [{ message }],
    },
  };
}

function getLocalName(uri?: string): string {
  if (!uri) return '';
  const match = uri.match(/[#/]([^#/]+)$/);
  return match?.[1] ?? uri;
}

function getPropertyErrorMessages(
  value: string[] | object[],
  actualCount?: number,
  maxCount?: number,
): string[] {
  if (
    maxCount !== undefined &&
    actualCount !== undefined &&
    actualCount > maxCount
  ) {
    return ['Bevat te veel waardes.'];
  }
  const isBlank = value.every((v) => typeof v === 'string' && !/[^\s]/.test(v));
  return isBlank ? ['Waarde mag niet leeg zijn'] : (value as string[]);
}

function createIndexOfUri(res: ValidatedPublication): Map<string, number> {
  const indexOfUri = new Map<string, number>();
  res.classes.forEach((classCollection) => {
    classCollection.objects.forEach((object) => {
      const objectIndex = classCollection.objects.indexOf(object) + 1;
      indexOfUri.set(object.uri, objectIndex);
    });
  });
  return indexOfUri;
}

function isCompliantObject(object: any): boolean {
  if (object.validCount !== object.totalCount) return false;
  if (object.sparqlValidationResults?.length) return false;
  return (object.properties ?? []).every(
    (property: any) =>
      property.valid !== false && !property.sparqlValidationResults?.length,
  );
}

function hasCompliantDocument(collection: any): boolean {
  return (
    collection.classURI === DOCUMENT_CLASS_URI &&
    collection.objects.some(isCompliantObject)
  );
}

function getErrorsFromMaturityLevel(
  res: ValidatedPublication,
): ValidationError[] {
  const errors: ValidationError[] = [];
  Object.entries(res.maturityLevelReport ?? {}).forEach(([key, value]) => {
    if (
      key !== 'maturityLevel1Report' &&
      key !== 'maturityLevel2Report' &&
      key !== 'maturityLevel3Report'
    ) {
      return;
    }
    const report = value as specificMaturityLevelReport;
    const maturityLevelString = `(Maturiteit: ${report.maturityLevel})`;

    report.missingClasses.forEach((missingClass) => {
      const classIndex = res.classes.findIndex(
        (c) => c.classURI === missingClass,
      );
      if (classIndex !== -1) {
        errors.push({
          url: `#validationBlock-${classIndex + 1}`,
          path: `${res.classes[classIndex]?.className ?? missingClass} ${maturityLevelString}`,
          messages: ['Klasse niet gevonden'],
          class: missingClass,
        });
      }
    });
    report.missingOptionalProperties.forEach((missing) => {
      const classIndex = res.classes.findIndex(
        (c) => c.classURI === missing.targetClass,
      );
      if (classIndex !== -1) {
        errors.push({
          url: `#validationBlock-${classIndex + 1}`,
          path: `${res.classes[classIndex]?.className ?? missing.targetClass} ${maturityLevelString}`,
          messages: ['Optionele eigenschap werd nergens gebruikt.'],
          class: missing.targetClass,
        });
      }
    });
    report.mandatarissenThatAreNotDereferenced?.forEach((mandataris) => {
      errors.push({
        url: '',
        path: `Mandataris ${maturityLevelString}`,
        messages: [
          `${mandataris} is geen correcte URI uit de mandatendatabank.`,
        ],
      });
    });
  });
  return errors;
}

/* The class and shape an error carries, spread into the error.
   The shape is the property's shape when the error is about a property (its
   usedShape, the property shape's URI), otherwise the subject's (its node
   shape). A shape is only written when it exists: a shape that is a blank node
   gets none, since its label changes with every validation. Absent values are
   left out rather than written as undefined, which would show up in the stored
   JSON.
   param:
   - subject: the validated subject the error belongs to
   - property: the validated property the error is about, if any
   returns:
   - { class, shape? }
*/
function classAndShape(
  subject: ValidatedSubject,
  property?: ValidatedProperty,
): Pick<ValidationError, 'class' | 'shape'> {
  const shape = property?.usedShape ?? subject.usedShape;
  return shape ? { class: subject.class, shape } : { class: subject.class };
}

function buildErrors(res: ValidatedPublication): ValidationError[] {
  const indexOfUri = createIndexOfUri(res);
  let errors: ValidationError[] = [];

  res.classes.forEach((obj, classIndex) => {
    if (hasCompliantDocument(obj)) return;
    obj.objects.forEach((object, objectIndex) => {
      // An error on the subject itself is about its node shape.
      const subject = classAndShape(object);
      object.sparqlValidationResults?.forEach((sparqlResult) => {
        const localName = getLocalName(sparqlResult.resultPath);
        const maturityLevelString = sparqlResult.maturityLevel
          ? `(Maturiteit: ${sparqlResult.maturityLevel})`
          : '';
        errors.push({
          url: `#validationBlock-${classIndex + 1}-${objectIndex + 1}`,
          path: `${object.className} ${indexOfUri.get(object.uri)} > ${localName} ${maturityLevelString}`,
          messages: [sparqlResult.resultMessage],
          ...subject,
        });
      });
      object.properties.forEach((property, propertyIndex) => {
        const newProperty = property as ValidatedProperty;
        // An error about a property is about its property shape.
        const propertySubject = classAndShape(object, newProperty);
        let url = `#validationBlock-${classIndex + 1}-${objectIndex + 1}-${propertyIndex + 1}`;
        if (!newProperty.valid) {
          if (obj.count === 1) {
            url = `#validationBlock-${classIndex + 1}-${propertyIndex + 1}`;
          }
          const maturityLevelString = newProperty.maturityLevel
            ? `(Maturiteit: ${newProperty.maturityLevel})`
            : '';
          errors.push({
            url,
            path: `${object.className} ${indexOfUri.get(object.uri)} > ${property.name} ${maturityLevelString}`,
            messages: getPropertyErrorMessages(
              property.value,
              newProperty.actualCount,
              newProperty.maxCount,
            ),
            ...propertySubject,
          });
        }
        newProperty.sparqlValidationResults?.forEach((sparqlResult) => {
          const maturityLevelString = sparqlResult.maturityLevel
            ? `(Maturiteit: ${sparqlResult.maturityLevel})`
            : '';
          errors.push({
            url,
            path: `${object.className} ${indexOfUri.get(object.uri)} > ${property.name} ${maturityLevelString}`,
            messages: [sparqlResult.resultMessage],
            ...propertySubject,
          });
        });
      });
    });
  });

  errors = errors.concat(getErrorsFromMaturityLevel(res));
  return errors;
}

const BLOCK = '#validationBlock-';

/* The key a property's shape is listed under in the minimized result: its shape URI,
   or, for a shape that is a blank node (no stable URI), the subject's class
   and the property's path.
*/
function shapeKey(subject: ValidatedSubject, property: ValidatedProperty) {
  return property.usedShape ?? `${subject.class} ${property.path}`;
}

function isValidatedProperty(
  property: ValidatedProperty | ProcessedProperty,
): property is ValidatedProperty {
  return 'valid' in property;
}

function isSubject(value: unknown): value is ValidatedSubject {
  return (
    typeof value === 'object' &&
    value !== null &&
    'uri' in value &&
    'properties' in value
  );
}

/* Turns a validation result into the minimized result that is stored: one entry per
   valid and per failing occurrence, each with the fragment of its block in
   frontend-validation-tool, plus every property shape they refer to.
   The fragments follow how the tool renders the full result (all indexes
   1-based, in the order of res.classes):
   - a class: C
   - a subject: C-O, or C when the class holds a single subject (the tool then
     shows that subject in place of the class)
   - a property of a subject: <subject>-P
   - a subject nested in a property's values: <property>-V, V counting every
     value, literals included
   Every top-level subject is listed once, at its own block. A subject that is
   only reachable as a nested value (a mandataris present at the zitting) is
   listed once, at its first nested block. Errors in a Document class that
   holds a conform document are left out, as the tool does.
   param:
   - res: the validation result
   - documentType: the type the publication was validated as
   returns:
   - the minimized result
*/
export function minimizeResult(
  res: ValidatedPublication,
  documentType: DocumentType,
): MinimizedResult {
  const minimized: MinimizedResult = {
    documentType,
    maturity: res.maturity ?? null,
    shapes: {},
    valid: [],
    errors: [],
  };
  const topLevel = new Set(
    res.classes.flatMap((collection) => collection.objects.map((o) => o.uri)),
  );
  const seen = new Set<string>();

  const visit = (
    subject: ValidatedSubject,
    url: string,
    reportErrors: boolean,
  ) => {
    if (reportErrors) {
      subject.sparqlValidationResults?.forEach((result) => {
        minimized.errors.push({
          message: result.resultMessage,
          url,
          ...(subject.usedShape ? { shape: subject.usedShape } : {}),
          class: subject.class,
          ...(result.maturityLevel
            ? { maturityLevel: result.maturityLevel }
            : {}),
        });
      });
    }
    subject.properties.forEach((property, propertyIndex) => {
      const propertyUrl = `${url}-${propertyIndex + 1}`;
      if (isValidatedProperty(property)) {
        const shape = shapeKey(subject, property);
        minimized.shapes[shape] ??= {
          class: subject.class,
          className: subject.className,
          property: property.name,
          path: property.path,
          ...(property.maturityLevel
            ? { maturityLevel: property.maturityLevel }
            : {}),
        };
        const sparqlResults = property.sparqlValidationResults ?? [];
        if (!property.valid) {
          if (reportErrors) {
            invalidPropertyErrors(property).forEach((error) => {
              minimized.errors.push({ ...error, url: propertyUrl, shape });
            });
          }
        } else if (property.actualCount > 0 && sparqlResults.length === 0) {
          minimized.valid.push({ shape, url: propertyUrl });
        }
        if (reportErrors) {
          sparqlResults.forEach((result) => {
            minimized.errors.push({
              message: result.resultMessage,
              url: propertyUrl,
              shape,
              ...(result.maturityLevel
                ? { maturityLevel: result.maturityLevel }
                : {}),
            });
          });
        }
      }
      (property.value as unknown[]).forEach((value, valueIndex) => {
        if (
          !isSubject(value) ||
          topLevel.has(value.uri) ||
          seen.has(value.uri)
        ) {
          return;
        }
        seen.add(value.uri);
        visit(value, `${propertyUrl}-${valueIndex + 1}`, true);
      });
    });
  };

  res.classes.forEach((collection, classIndex) => {
    const classUrl = `${BLOCK}${classIndex + 1}`;
    const reportErrors = !hasCompliantDocument(collection);
    if (reportErrors) {
      collection.sparqlValidationResults?.forEach((result) => {
        minimized.errors.push({
          message: result.resultMessage,
          url: classUrl,
          class: collection.classURI,
          ...(result.maturityLevel
            ? { maturityLevel: result.maturityLevel }
            : {}),
        });
      });
    }
    collection.objects.forEach((subject, objectIndex) => {
      const url =
        collection.count === 1 ? classUrl : `${classUrl}-${objectIndex + 1}`;
      visit(subject, url, reportErrors);
    });
  });

  minimized.errors.push(...maturityLevelErrors(res, minimized.shapes));
  return minimized;
}

/* The errors of an invalid property, as text. getPropertyErrorMessages (the
   frontend's) returns a fixed message for too many values or an empty value,
   but otherwise the values themselves, which can be nested subjects. Those are
   turned into one "invalid value" error per value, naming the value (a nested
   subject by its URI), so a stored message is always text.
   param:
   - property: the invalid property
   returns:
   - { message, value? } per error
*/
function invalidPropertyErrors(
  property: ValidatedProperty,
): Pick<MinimizedError, 'message' | 'value'>[] {
  const messages = getPropertyErrorMessages(
    property.value,
    property.actualCount,
    property.maxCount,
  );
  if (messages !== property.value) {
    return messages.map((message) => ({ message }));
  }
  return (property.value as unknown[]).map((value) => ({
    message: 'Ongeldige waarde',
    value: isSubject(value) ? value.uri : String(value),
  }));
}

/* The errors the maturity-level report adds on top of the per-subject results:
   a class that was not found, an optional property no subject used, and a
   mandataris that is not a URI from the mandatendatabank. They carry the level
   they belong to. An unused optional property also names its shape when the
   minimized result lists one for that class and path, so it fails that shape rather
   than counting as a separate rule.
   param:
   - res: the validation result
   - shapes: the minimized result's shapes, to match unused optional properties against
   returns:
   - the errors, in the order of the levels
*/
function maturityLevelErrors(
  res: ValidatedPublication,
  shapes: Record<string, MinimizedShape>,
): MinimizedError[] {
  const errors: MinimizedError[] = [];
  const classUrl = (classURI: string) => {
    const index = res.classes.findIndex((c) => c.classURI === classURI);
    return index === -1 ? {} : { url: `${BLOCK}${index + 1}` };
  };
  const shapeFor = (classURI: string, path: string) => {
    const match = Object.entries(shapes).find(
      ([, shape]) => shape.class === classURI && shape.path === path,
    );
    return match ? { shape: match[0] } : {};
  };

  Object.entries(res.maturityLevelReport ?? {}).forEach(([key, value]) => {
    if (
      key !== 'maturityLevel1Report' &&
      key !== 'maturityLevel2Report' &&
      key !== 'maturityLevel3Report'
    ) {
      return;
    }
    const report = value as specificMaturityLevelReport;
    const level = report.maturityLevel
      ? { maturityLevel: report.maturityLevel }
      : {};
    report.missingClasses.forEach((missingClass) => {
      errors.push({
        message: 'Klasse niet gevonden',
        ...classUrl(missingClass),
        class: missingClass,
        ...level,
      });
    });
    report.missingOptionalProperties.forEach((missing) => {
      errors.push({
        message: 'Optionele eigenschap werd nergens gebruikt.',
        ...classUrl(missing.targetClass),
        ...shapeFor(missing.targetClass, missing.path),
        class: missing.targetClass,
        path: missing.path,
        ...level,
      });
    });
    report.mandatarissenThatAreNotDereferenced?.forEach((mandataris) => {
      errors.push({
        message: `${mandataris} is geen correcte URI uit de mandatendatabank.`,
        ...level,
      });
    });
  });
  return errors;
}

/* How many rules each maturity level has and how many of them passed, worked
   out from a stored minimized result. Not stored: it is how a consumer computes the
   percentage per level, kept here as the reference the README describes.
   - Every shape with a maturity level is one rule of that level. It fails when
     an error names it, whatever level that error carries; an optional property
     without a value is not an error, so its shape passes.
   - An error with a maturity level that names no listed shape (a missing
     class, an error on a subject's node shape, a mandataris) is a failed rule
     of its level, counted once per class, shape, path and message.
   param:
   - result: a stored minimized result
   returns:
   - per level, { rules, passed }
*/
export function maturityLevelScores(
  result: MinimizedResult,
): Record<string, { rules: number; passed: number }> {
  const failedShapes = new Set(
    result.errors
      .map((error) => error.shape)
      .filter((shape): shape is string => !!shape && shape in result.shapes),
  );
  const scores: Record<string, { rules: number; passed: number }> = {};
  const score = (level: string) => (scores[level] ??= { rules: 0, passed: 0 });

  Object.entries(result.shapes).forEach(([key, shape]) => {
    if (!shape.maturityLevel) return;
    const levelScore = score(shape.maturityLevel);
    levelScore.rules++;
    if (!failedShapes.has(key)) levelScore.passed++;
  });

  const otherRules = new Set<string>();
  result.errors.forEach((error) => {
    if (!error.maturityLevel) return;
    if (error.shape && error.shape in result.shapes) return;
    const rule = [
      error.maturityLevel,
      error.class,
      error.shape,
      error.path,
      error.message,
    ].join('\u0000');
    if (otherRules.has(rule)) return;
    otherRules.add(rule);
    score(error.maturityLevel).rules++;
  });
  return scores;
}
