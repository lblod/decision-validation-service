import {
  fetchDocument,
  getBlueprintOfDocumentType,
  getExampleOfDocumentType,
  serializeRdfDataset,
  validatePublication,
} from '@lblod/lib-decision-validation';
import type {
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

// The report the frontend consumes: the raw ValidatedPublication plus the
// flattened errors derived from it (mirrors frontend-validation-tool). The
// SHACL report is only present when asked for, and then as Turtle text.
export type ValidationReport = {
  res: Omit<ValidatedPublication, 'shaclReport'> & { shaclReport?: string };
  errors: ValidationError[];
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
   - the same { res, errors } object the frontend builds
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
  return { res: result, errors };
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
   publication was never parsed, so there is no SHACL report: the JSON of
   `{ res, errors }` is what gets stored.
   param:
   - publicationUrl: the URL prov:wasDerivedFrom pointed at
   - error: the last fetch error
   returns:
   - { res, errors } with the fetch failure as the only error
*/
export function buildFetchFailureReport(
  publicationUrl: string,
  error: unknown,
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
