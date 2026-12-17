import {
  fetchDocument,
  getBlueprintOfDocumentType,
  getExampleOfDocumentType,
  serializeRdfDataset,
  validatePublication,
} from '@lblod/lib-decision-validation';
import type {
  ClassCollection,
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

// A property shape the publication was validated against: a maturity rule
// that each subject's property passes or fails.
export type MinimizedShapeRule = {
  class: string;
  className: string;
  property: string;
  path: string;
  maturityLevel?: string;
};

// A SPARQL constraint (sh:sparql) of a shape the publication was validated
// against: a maturity rule of its own, held by shape. Its level can differ
// from the shape's. path is only present when shape is a property shape.
export type MinimizedConstraintRule = {
  shape: string;
  class: string;
  className: string;
  path?: string;
  maturityLevel?: string;
  message: string;
};

// A rule the publication was validated against, described once so the
// minimized result's entries only need to name it. A constraint rule is the
// one with a shape.
export type MinimizedRule = MinimizedShapeRule | MinimizedConstraintRule;

export function isConstraintRule(
  rule: MinimizedRule,
): rule is MinimizedConstraintRule {
  return 'shape' in rule;
}

// One valid occurrence of a rule: a property of a subject that has a value and
// passed its shape, or a block (a subject, a property) where a SPARQL
// constraint was checked and passed.
export type MinimizedValid = {
  rule: string;
  url: string;
};

// One error, counted like an entry in the validation tool's error list. An
// error about a property or from a SPARQL constraint names its rule; an error
// about a subject, a class or the publication as a whole names the class (and
// path) instead. url is absent when the error has no block in the validation
// tool. values are the offending values of an invalid property (a nested
// subject by its URI), when the error is about the values rather than their
// count. maturityLevel is the error's own level, when it has one; otherwise
// its rule's level applies.
export type MinimizedError = {
  message: string;
  values?: string[];
  url?: string;
  rule?: string;
  class?: string;
  path?: string;
  maturityLevel?: string;
};

// What is stored for a report: every valid and every failing occurrence, each
// with the fragment of its block in frontend-validation-tool, plus the rules
// they refer to. It grows with the number of occurrences, not with the size of
// the publication's content.
export type MinimizedResult = {
  documentType: string;
  maturity: string | null;
  rules: Record<string, MinimizedRule>;
  valid: MinimizedValid[];
  errors: MinimizedError[];
};

// A validation: the raw ValidatedPublication frontend-validation-tool renders,
// and the minimized result that is stored. The SHACL report is only present
// when asked for, and then as Turtle text.
export type ValidationReport = {
  res: Omit<ValidatedPublication, 'shaclReport'> & { shaclReport?: string };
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
   - { res, minimizedResult }: the result the frontend renders, and the
     minimized result that is stored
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
  const minimizedResult = minimizeResult(
    res,
    documentType,
    sparqlConstraints(blueprint),
  );
  return { res: result, minimizedResult };
}

const SHACL = 'http://www.w3.org/ns/shacl#';
const MATURITY_LEVEL_URI =
  'http://lblod.data.gift/vocabularies/besluit/maturiteitsniveau';

/* The SPARQL constraints (sh:sparql) of a document type's shapes, each with
   the shape that holds it, the shape's class and path, and the constraint's
   own maturity level and message.
   Each is keyed by a URI: the constraint's own URI when it has one, otherwise
   the shape's URI followed by -sparql-<n>, n its position (1-based) among the
   shape's constraints ordered by message. Giving the constraints those URIs in
   the shapes keeps the keys the same. A constraint of a shape without a URI
   is left out: it has no stable key.
   param:
   - blueprint: the document type's shapes, as triples
   returns:
   - the constraints by key
*/
export function sparqlConstraints(
  blueprint: Bindings[],
): Record<string, MinimizedConstraintRule> {
  const triples = blueprint.map((binding) => ({
    s: binding.get('s')!,
    p: binding.get('p')!.value,
    o: binding.get('o')!,
  }));
  const objectOf = (subject: string, predicate: string) =>
    triples.find((t) => t.s.value === subject && t.p === predicate)?.o.value;
  const classOf = (shape: string) =>
    objectOf(shape, `${SHACL}targetClass`) ??
    objectOf(
      triples.find((t) => t.p === `${SHACL}property` && t.o.value === shape)?.s
        .value ?? '',
      `${SHACL}targetClass`,
    );

  const constraintsByShape = new Map<
    string,
    { uri?: string; constraint: MinimizedConstraintRule }[]
  >();
  triples
    .filter((t) => t.p === `${SHACL}sparql` && t.s.termType === 'NamedNode')
    .forEach(({ s, o }) => {
      const shape = s.value;
      const classUri = classOf(shape);
      const message = objectOf(o.value, `${SHACL}message`);
      if (!classUri || message === undefined) return;
      const path = objectOf(shape, `${SHACL}path`);
      const maturityLevel = objectOf(o.value, MATURITY_LEVEL_URI);
      const entries = constraintsByShape.get(shape) ?? [];
      entries.push({
        ...(o.termType === 'NamedNode' ? { uri: o.value } : {}),
        constraint: {
          shape,
          class: classUri,
          className: getLocalName(classUri),
          ...(path ? { path } : {}),
          ...withMaturityLevel(maturityLevel),
          message,
        },
      });
      constraintsByShape.set(shape, entries);
    });

  const constraints: Record<string, MinimizedConstraintRule> = {};
  constraintsByShape.forEach((entries, shape) => {
    entries
      .sort((a, b) => a.constraint.message.localeCompare(b.constraint.message))
      .forEach(({ uri, constraint }, index) => {
        constraints[uri ?? `${shape}-sparql-${index + 1}`] = constraint;
      });
  });
  return constraints;
}

// The last segment of a URI, after its last # or /.
function getLocalName(uri: string): string {
  return uri.slice(Math.max(uri.lastIndexOf('#'), uri.lastIndexOf('/')) + 1);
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
   - { res, minimizedResult } with the fetch failure as the only error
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
    minimizedResult: {
      documentType,
      maturity: null,
      rules: {},
      valid: [],
      errors: [{ message }],
    },
  };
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

const BLOCK = '#validationBlock-';

/* The key a property's shape rule is listed under in the minimized result: its shape URI,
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
   valid occurrence and per error, each with the fragment of its block in
   frontend-validation-tool, plus every rule they refer to. The
   errors are the ones the tool lists, so their number is the tool's count.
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
   listed once, at its first nested block, with its valid occurrences and
   rules but without errors: the tool's error list only covers top-level
   subjects. Errors in a Document class that holds a conform document are left
   out, as the tool does.
   A class collection's own sparqlValidationResults are not listed: the library
   only fills them with copies of the maturity-level report's missing classes
   and unused optional properties, which maturityLevelErrors adds with their
   class, path, rule and level.
   The rules are every property shape seen, and the SPARQL constraints of a
   shape the publication was validated against: a listed property shape, or
   the node shape of a listed subject. A constraint is valid at every block (a subject of its node
   shape, a property of its property shape) where no SPARQL result has its
   message; a SPARQL result with its shape and message is an error naming
   only that rule.
   param:
   - res: the validation result
   - documentType: the type the publication was validated as
   - constraints: the document type's SPARQL constraints, by key (see
     sparqlConstraints)
   returns:
   - the minimized result
*/
export function minimizeResult(
  res: ValidatedPublication,
  documentType: DocumentType,
  constraints: Record<string, MinimizedConstraintRule> = {},
): MinimizedResult {
  const context: MinimizeContext = {
    minimizedResult: {
      documentType,
      maturity: res.maturity ?? null,
      rules: {},
      valid: [],
      errors: [],
    },
    topLevelSubjectUris: new Set(
      res.classes.flatMap((collection) =>
        collection.objects.map((subject) => subject.uri),
      ),
    ),
    listedNestedSubjectUris: new Set(),
    constraintsByShape: new Map(),
    listedNodeShapes: new Set(),
  };
  Object.entries(constraints).forEach(([key, constraint]) => {
    const entries = context.constraintsByShape.get(constraint.shape) ?? [];
    entries.push([key, constraint]);
    context.constraintsByShape.set(constraint.shape, entries);
  });

  res.classes.forEach((collection, classIndex) => {
    const includeErrors = !hasCompliantDocument(collection);
    collection.objects.forEach((subject, objectIndex) => {
      const subjectUrl = subjectBlockUrl(collection, classIndex, objectIndex);
      addSubject(context, subject, subjectUrl, includeErrors);
    });
  });

  const { minimizedResult } = context;
  // After the walk, rules only holds property shapes: a constraint is listed
  // when its shape is one of them or the node shape of a listed subject.
  const listedShapes = new Set([
    ...Object.keys(minimizedResult.rules),
    ...context.listedNodeShapes,
  ]);
  Object.entries(constraints).forEach(([key, constraint]) => {
    if (listedShapes.has(constraint.shape)) {
      minimizedResult.rules[key] = constraint;
    }
  });
  minimizedResult.errors.push(
    ...maturityLevelErrors(res, minimizedResult.rules),
  );
  return minimizedResult;
}

// What minimizeResult builds up while it walks the result.
type MinimizeContext = {
  minimizedResult: MinimizedResult;
  // Subjects listed at their own block, so never again as a nested value.
  topLevelSubjectUris: Set<string>;
  // Subjects only reachable as a nested value that are already listed.
  listedNestedSubjectUris: Set<string>;
  // The document type's SPARQL constraints, as [key, constraint] by shape.
  constraintsByShape: Map<string, [string, MinimizedConstraintRule][]>;
  // The node shapes of the listed subjects.
  listedNodeShapes: Set<string>;
};

/* Lists the SPARQL constraints of a shape at a block, and the SPARQL results
   found there: a constraint of the shape is valid at the block when no result
   has its message; a result with a constraint's message is an error naming
   that constraint, any other result an error naming errorFields and its own
   maturity level.
   param:
   - context: what is built up so far
   - shape: the shape checked at the block, if it has a key
   - results: the SPARQL results at the block
   - url: the fragment of the block
   - includeErrors: false to list only valid occurrences
   - errorFields: what an error without a constraint names
   returns:
   - whether a result has no constraint
*/
function addSparqlOccurrences(
  context: MinimizeContext,
  shape: string | undefined,
  results: { resultMessage: string; maturityLevel?: string }[],
  url: string,
  includeErrors: boolean,
  errorFields: Partial<MinimizedError>,
): boolean {
  const { minimizedResult } = context;
  const constraints = (shape && context.constraintsByShape.get(shape)) || [];
  const keyFor = (message: string) =>
    constraints.find(([, constraint]) => constraint.message === message)?.[0];
  constraints.forEach(([key, constraint]) => {
    if (!results.some((result) => result.resultMessage === constraint.message))
      minimizedResult.valid.push({ rule: key, url });
  });
  if (includeErrors) {
    results.forEach((result) => {
      const message = result.resultMessage;
      const constraint = keyFor(message);
      if (constraint) {
        minimizedResult.errors.push({ message, url, rule: constraint });
        return;
      }
      minimizedResult.errors.push({
        message,
        url,
        ...errorFields,
        ...withMaturityLevel(result.maturityLevel),
      });
    });
  }
  return results.some((result) => !keyFor(result.resultMessage));
}

/* The fragment of a top-level subject's block: C-O, or C when its class holds
   a single subject.
*/
function subjectBlockUrl(
  collection: ClassCollection,
  classIndex: number,
  objectIndex: number,
): string {
  const classBlockUrl = `${BLOCK}${classIndex + 1}`;
  return collection.count === 1
    ? classBlockUrl
    : `${classBlockUrl}-${objectIndex + 1}`;
}

/* Lists a subject: the errors on its node shape, then each property's
   occurrences, then the nested subjects among the property's values.
   param:
   - context: what is built up so far
   - subject: the subject to list
   - subjectUrl: the fragment of the subject's block
   - includeErrors: false to list only valid occurrences (a conform document,
     a nested subject)
*/
function addSubject(
  context: MinimizeContext,
  subject: ValidatedSubject,
  subjectUrl: string,
  includeErrors: boolean,
) {
  if (subject.usedShape) context.listedNodeShapes.add(subject.usedShape);
  addSparqlOccurrences(
    context,
    subject.usedShape,
    subject.sparqlValidationResults ?? [],
    subjectUrl,
    includeErrors,
    { class: subject.class },
  );
  subject.properties.forEach((property, propertyIndex) => {
    const propertyUrl = `${subjectUrl}-${propertyIndex + 1}`;
    if (isValidatedProperty(property)) {
      addPropertyOccurrences(
        context,
        subject,
        property,
        propertyUrl,
        includeErrors,
      );
    }
    addNestedSubjects(context, property, propertyUrl);
  });
}

/* Describes a property's shape as a rule in the minimized result, once.
   returns:
   - the key the rule is listed under
*/
function registerShape(
  context: MinimizeContext,
  subject: ValidatedSubject,
  property: ValidatedProperty,
): string {
  const shape = shapeKey(subject, property);
  context.minimizedResult.rules[shape] ??= {
    class: subject.class,
    className: subject.className,
    property: property.name,
    path: property.path,
    ...withMaturityLevel(property.maturityLevel),
  };
  return shape;
}

/* Lists a property of a subject: its shape is valid when it passed, has a
   value and no SPARQL result outside its shape's constraints; an invalid value
   or count is an error. Then its shape's SPARQL constraints and results (see
   addSparqlOccurrences). An optional property without a value is neither
   valid nor an error for its shape.
   param:
   - context: what is built up so far
   - subject: the subject the property belongs to
   - property: the validated property
   - propertyUrl: the fragment of the property's block
   - includeErrors: false to list only a valid occurrence
*/
function addPropertyOccurrences(
  context: MinimizeContext,
  subject: ValidatedSubject,
  property: ValidatedProperty,
  propertyUrl: string,
  includeErrors: boolean,
) {
  const { minimizedResult } = context;
  const shape = registerShape(context, subject, property);
  const validCount = minimizedResult.valid.length;
  if (includeErrors && !property.valid) {
    minimizedResult.errors.push({
      ...invalidPropertyError(property),
      url: propertyUrl,
      rule: shape,
    });
  }
  const hasOtherResults = addSparqlOccurrences(
    context,
    shape,
    property.sparqlValidationResults ?? [],
    propertyUrl,
    includeErrors,
    { rule: shape },
  );
  // The shape's own valid occurrence comes before its constraints'.
  if (property.valid && property.actualCount > 0 && !hasOtherResults) {
    minimizedResult.valid.splice(validCount, 0, {
      rule: shape,
      url: propertyUrl,
    });
  }
}

/* Lists the subjects among a property's values that are not listed elsewhere:
   not a top-level subject, and not already listed under another property.
   Each gets the block <property>-V, V its position among all values. Only
   their valid occurrences and rules are listed: the tool's error list leaves
   the errors of nested subjects out.
   param:
   - context: what is built up so far
   - property: the property whose values to look at
   - propertyUrl: the fragment of the property's block
*/
function addNestedSubjects(
  context: MinimizeContext,
  property: ValidatedProperty | ProcessedProperty,
  propertyUrl: string,
) {
  (property.value as unknown[]).forEach((value, valueIndex) => {
    if (!isSubject(value)) return;
    if (context.topLevelSubjectUris.has(value.uri)) return;
    if (context.listedNestedSubjectUris.has(value.uri)) return;
    context.listedNestedSubjectUris.add(value.uri);
    const nestedSubjectUrl = `${propertyUrl}-${valueIndex + 1}`;
    addSubject(context, value, nestedSubjectUrl, false);
  });
}

// A maturity level spread into an entry, left out rather than undefined.
function withMaturityLevel(maturityLevel?: string): { maturityLevel?: string } {
  return maturityLevel ? { maturityLevel } : {};
}

/* The error of an invalid property, as text: one error, like the tool's one
   entry. getPropertyErrorMessages (the frontend's) returns a fixed message for
   too many values or an empty value, but otherwise the values themselves,
   which can be nested subjects. With no value found, that value is the
   library's placeholder ("Waarde niet gevonden"), which is the message.
   Otherwise they are the offending values: an "invalid value" error naming
   them (a nested subject by its URI), so a stored message is always text.
   param:
   - property: the invalid property
   returns:
   - { message, values? }
*/
function invalidPropertyError(
  property: ValidatedProperty,
): Pick<MinimizedError, 'message' | 'values'> {
  const messages = getPropertyErrorMessages(
    property.value,
    property.actualCount,
    property.maxCount,
  );
  if (messages !== property.value || property.actualCount === 0) {
    return { message: messages.map(String).join(' ') };
  }
  return {
    message: 'Ongeldige waarde',
    values: (property.value as unknown[]).map((value) =>
      isSubject(value) ? value.uri : String(value),
    ),
  };
}

/* The errors the maturity-level report adds on top of the per-subject results:
   a class that was not found, an optional property no subject used, and a
   mandataris that is not a URI from the mandatendatabank. They carry the level
   they belong to. As in the tool, a missing class or unused optional property
   is only listed when its class has a block in the result. An unused
   optional property also names the property-shape rule the minimized result
   lists for that class and path, so it fails that rule rather than counting
   as a separate one.
   param:
   - res: the validation result
   - rules: the minimized result's rules, to match unused optional properties
     against
   returns:
   - the errors, in the order of the levels
*/
function maturityLevelErrors(
  res: ValidatedPublication,
  rules: Record<string, MinimizedRule>,
): MinimizedError[] {
  const errors: MinimizedError[] = [];
  const classUrl = (classURI: string) => {
    const index = res.classes.findIndex((c) => c.classURI === classURI);
    return index === -1 ? undefined : `${BLOCK}${index + 1}`;
  };
  const shapeFor = (classURI: string, path: string) => {
    const match = Object.entries(rules).find(
      ([, rule]) =>
        !isConstraintRule(rule) &&
        rule.class === classURI &&
        rule.path === path,
    );
    return match ? { rule: match[0] } : {};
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
    const level = withMaturityLevel(report.maturityLevel);
    report.missingClasses.forEach((missingClass) => {
      const url = classUrl(missingClass);
      if (!url) return;
      errors.push({
        message: 'Klasse niet gevonden',
        url,
        class: missingClass,
        ...level,
      });
    });
    report.missingOptionalProperties.forEach((missing) => {
      const url = classUrl(missing.targetClass);
      if (!url) return;
      errors.push({
        message: 'Optionele eigenschap werd nergens gebruikt.',
        url,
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
   out from a stored minimized result. Not stored: it is how a consumer computes
   the percentage per level, kept here as the reference the README describes.
   The rules of a level:
   - every listed rule (a property shape, a SPARQL constraint) of that level
   - every error of that level of its own that is not assigned to a listed
     rule, counted once per level, class, rule, path and message
   An error is assigned to the rule it names when that rule is listed and the
   error has no level of its own or the rule's level (an invalid property, an
   unused optional property, a failing constraint). Otherwise it is a failed
   rule of its own level (a missing class, a mandataris, an error whose level
   differs from its rule's), and without any level it counts toward no level.
   A listed rule passes unless an error is assigned to it. An optional property
   without a value is not an error, so its rule passes.
   param:
   - result: a stored minimized result
   returns:
   - per level, { rules, passed }
*/
export function maturityLevelScores(
  result: MinimizedResult,
): Record<string, { rules: number; passed: number }> {
  const failedRules = new Set<string>();
  const otherRules = new Set<string>();
  result.errors.forEach((error) => {
    const rule = error.rule ? result.rules[error.rule] : undefined;
    if (
      rule &&
      (!error.maturityLevel || error.maturityLevel === rule.maturityLevel)
    ) {
      failedRules.add(error.rule!);
      return;
    }
    if (!error.maturityLevel) return;
    otherRules.add(
      [
        error.maturityLevel,
        error.class,
        error.rule,
        error.path,
        error.message,
      ].join('\u0000'),
    );
  });

  const scores: Record<string, { rules: number; passed: number }> = {};
  const addRule = (level: string | undefined, failed: boolean) => {
    if (!level) return;
    const levelScore = (scores[level] ??= { rules: 0, passed: 0 });
    levelScore.rules++;
    if (!failed) levelScore.passed++;
  };
  Object.entries(result.rules).forEach(([key, rule]) =>
    addRule(rule.maturityLevel, failedRules.has(key)),
  );
  otherRules.forEach((rule) => addRule(rule.split('\u0000')[0], true));
  return scores;
}
