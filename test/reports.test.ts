import { describe, expect, test, vi } from 'vitest';
import { MaturityLevel } from '@lblod/lib-decision-validation/dist/types/index.js';
import type { ValidationReport } from '../lib/validation';

/*
 * What matters is how a ValidationReport is turned into the literal written to
 * the store (and that it reads back), and the graph/prefix choice. updateSudo
 * is mocked only so the generated query text can be inspected.
 */
const updateSudo = vi.fn(async (_query: string) => null);
vi.mock('@lblod/mu-auth-sudo', () => ({
  updateSudo: (...args: unknown[]) => updateSudo(...(args as [string])),
}));

const { reportToJson, storeReport } = await import('../lib/reports');
import { SERVICE_URI } from '../lib/env';

const SHACL = 'http://www.w3.org/ns/shacl#';
const XSD_BOOLEAN = 'http://www.w3.org/2001/XMLSchema#boolean';
const SUBJECT = 'https://example.org/zittingen/1/notulen';
const SOURCE = 'https://example.org/zittingen/1/notulen/publication.html';

function report(): ValidationReport {
  return {
    res: {
      classes: [],
      maturity: MaturityLevel.Niveau0,
    },
    errors: [
      { url: '#validationBlock-1', path: 'Document > titel', messages: ['x'] },
    ],
    minimizedResult: {
      documentType: 'Notulen',
      maturity: 'Niveau 0',
      shapes: {
        'http://example.org/shapes/titel': {
          class: 'http://xmlns.com/foaf/0.1/Document',
          className: 'Document',
          property: 'titel',
          path: 'http://purl.org/dc/terms/title',
          maturityLevel: 'Niveau 1',
        },
      },
      valid: [],
      errors: [
        {
          message: 'x',
          url: '#validationBlock-1-1',
          shape: 'http://example.org/shapes/titel',
        },
      ],
    },
  };
}

const DOCUMENT_SHAPE =
  'https://data.vlaanderen.be/shacl/besluit-publicatie#DocumentShape';
const AGENDAPUNT_SHAPE =
  'https://data.vlaanderen.be/shacl/besluit-publicatie#AgendapuntShape';

// A report whose subjects were validated against shapes: two subjects share
// the DocumentShape, one nested subject uses the AgendapuntShape.
function reportWithShapes(): ValidationReport {
  const source = report();
  source.res.classes = [
    {
      classURI: 'http://example.org/Document',
      className: 'Document',
      count: 2,
      objects: [
        {
          uri: 'http://example.org/document',
          class: 'http://example.org/Document',
          className: 'Document',
          usedShape: DOCUMENT_SHAPE,
          totalCount: 1,
          properties: [
            {
              name: 'agendapunt',
              path: 'http://example.org/agendapunt',
              description: '',
              value: [
                {
                  uri: 'http://example.org/agendapunt/1',
                  class: 'http://example.org/Agendapunt',
                  className: 'Agendapunt',
                  usedShape: AGENDAPUNT_SHAPE,
                  totalCount: 0,
                  properties: [],
                },
              ],
              minCount: 1,
              actualCount: 1,
              valid: true,
            },
          ],
        },
        {
          uri: 'http://example.org/document-2',
          class: 'http://example.org/Document',
          className: 'Document',
          usedShape: DOCUMENT_SHAPE,
          totalCount: 0,
          properties: [],
        },
      ],
    },
  ] as unknown as ValidationReport['res']['classes'];
  return source;
}

describe('reportToJson', () => {
  test('serialises only the minimized result', async () => {
    const source = report();
    const parsed = JSON.parse(await reportToJson(source));

    expect(parsed).toEqual(source.minimizedResult);
  });

  test('never stores the full result, the errors list or the SHACL report', async () => {
    const source = reportWithShapes();
    source.res.shaclReport =
      '<http://example.org/s> <http://example.org/p> "o" .';
    const parsed = JSON.parse(await reportToJson(source));

    expect(parsed).not.toHaveProperty('res');
    expect(Object.keys(parsed).sort()).toEqual([
      'documentType',
      'errors',
      'maturity',
      'shapes',
      'valid',
    ]);
    // Nothing of the subjects' content ends up in the literal.
    const json = await reportToJson(source);
    expect(json).not.toContain('http://example.org/agendapunt/1');
    expect(json).not.toContain('<http://example.org/s>');
  });
});

describe('storeReport', () => {
  test('writes the report to the default graph with conforms, created and json', async () => {
    updateSudo.mockClear();
    const created = new Date('2026-12-04T10:20:30.000Z');

    const stored = await storeReport(report(), {
      subject: SUBJECT,
      source: SOURCE,
      conforms: false,
      created,
    });

    expect(stored.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(stored.uri).toBe(`http://data.lblod.info/id/reports/${stored.id}`);

    expect(updateSudo).toHaveBeenCalledTimes(1);
    const text = updateSudo.mock.calls[0][0];
    expect(text).toContain(
      'GRAPH <http://mu.semte.ch/graphs/validation-reports>',
    );
    expect(text).toContain(
      `<${stored.uri}> a <http://www.w3.org/ns/shacl#ValidationReport>`,
    );
    expect(text).toContain(
      `<http://mu.semte.ch/vocabularies/core/uuid> """${stored.id}"""`,
    );
    expect(text).toContain(`<http://purl.org/dc/terms/subject> <${SUBJECT}>`);
    expect(text).toContain(
      `<http://www.w3.org/ns/prov#wasDerivedFrom> <${SOURCE}>`,
    );
    expect(text).toContain(
      `<http://www.w3.org/ns/prov#wasGeneratedBy> <${SERVICE_URI}>`,
    );
    expect(text).toContain(`<${SHACL}conforms> "false"^^<${XSD_BOOLEAN}>`);
    // Second precision, as in the report format.
    expect(text).toContain(
      '<http://purl.org/dc/terms/created> "2026-12-04T10:20:30.000Z"^^<http://www.w3.org/2001/XMLSchema#dateTime>',
    );
    // The JSON is a sparqlEscapeString literal: wrapped in """...""" with
    // quotes/backslashes escaped. Unescaping it yields the report as JSON.
    const match = text.match(/libDecisionValidationJSON> """(.*)""" \./);
    expect(match).not.toBeNull();
    const json = match![1].replace(/\\(.)/g, '$1');
    expect(() => JSON.parse(json)).not.toThrow();
  });

  test('honours a configured graph', async () => {
    updateSudo.mockClear();
    await storeReport(report(), {
      subject: SUBJECT,
      source: SOURCE,
      conforms: true,
      graph: 'http://example.org/reports',
    });
    const text = updateSudo.mock.calls[0][0];
    expect(text).toContain('GRAPH <http://example.org/reports>');
    expect(text).toContain(`<${SHACL}conforms> "true"^^<${XSD_BOOLEAN}>`);
  });

  test('marks a fetch failure with ext:fetchFailed', async () => {
    updateSudo.mockClear();
    await storeReport(report(), {
      subject: SUBJECT,
      source: SOURCE,
      conforms: false,
      fetchFailed: true,
    });
    const text = updateSudo.mock.calls[0][0];
    expect(text).toContain(
      '<http://mu.semte.ch/vocabularies/ext/fetchFailed> "true"^^<http://www.w3.org/2001/XMLSchema#boolean>',
    );
  });

  test('leaves ext:fetchFailed out of a real validation report', async () => {
    updateSudo.mockClear();
    await storeReport(report(), {
      subject: SUBJECT,
      source: SOURCE,
      conforms: true,
    });
    const text = updateSudo.mock.calls[0][0];
    expect(text).not.toContain('fetchFailed');
    // The fetchFailed line is empty but leaves no dangling separator: the
    // predicate after it still starts with its own semicolon-terminated line.
    expect(text).toContain(`<${SHACL}conforms> "true"^^<${XSD_BOOLEAN}> ;\n`);
    expect(text).toContain('<http://purl.org/dc/terms/created> "');
  });

  test('logs the stored report URI at debug level', async () => {
    updateSudo.mockClear();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const stored = await storeReport(report(), {
      subject: SUBJECT,
      source: SOURCE,
      conforms: true,
    });

    // LOG_LEVEL=debug is set by the test setup, so the line is logged.
    expect(logSpy).toHaveBeenCalledWith(
      '[debug]',
      `stored report ${stored.uri} for ${SUBJECT}`,
    );
    logSpy.mockRestore();
  });

  test('logs nothing when writing the report fails', async () => {
    updateSudo.mockClear();
    updateSudo.mockRejectedValueOnce(new Error('store down'));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(
      storeReport(report(), {
        subject: SUBJECT,
        source: SOURCE,
        conforms: true,
      }),
    ).rejects.toThrow('store down');

    expect(logSpy).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });

  test('does not write sh:sourceShape, since each error names its shape', async () => {
    updateSudo.mockClear();
    await storeReport(reportWithShapes(), {
      subject: SUBJECT,
      source: SOURCE,
      conforms: false,
    });

    const text = updateSudo.mock.calls[0][0];
    // The JSON keeps each subject's usedShape; only the triple is gone.
    const json = text.slice(text.indexOf('libDecisionValidationJSON'));
    expect(json).not.toContain(`<${SHACL}sourceShape>`);
    expect(text).not.toContain(`<${SHACL}sourceShape>`);
  });

  test('leaves sh:sourceShape out of a fetch-failure report', async () => {
    updateSudo.mockClear();
    await storeReport(report(), {
      subject: SUBJECT,
      source: SOURCE,
      conforms: false,
    });

    const text = updateSudo.mock.calls[0][0];
    expect(text).not.toContain('sourceShape');
  });

  test('stores the generation duration in whole milliseconds', async () => {
    updateSudo.mockClear();
    await storeReport(report(), {
      subject: SUBJECT,
      source: SOURCE,
      conforms: true,
      durationMs: 4520.7,
    });

    const text = updateSudo.mock.calls[0][0];
    expect(text).toContain(
      '<http://mu.semte.ch/vocabularies/ext/validationDurationMs> "4521"^^<http://www.w3.org/2001/XMLSchema#integer>',
    );
  });

  test('leaves the duration out when it is unknown', async () => {
    updateSudo.mockClear();
    await storeReport(report(), {
      subject: SUBJECT,
      source: SOURCE,
      conforms: true,
    });

    const text = updateSudo.mock.calls[0][0];
    expect(text).not.toContain('validationDurationMs');
  });

  test('stores a reusing report as a pointer without a result of its own', async () => {
    updateSudo.mockClear();
    const reusedUri = 'http://data.lblod.info/id/reports/original';

    await storeReport(undefined, {
      subject: SUBJECT,
      source: SOURCE,
      conforms: false,
      fetchFailed: true,
      reusesReport: reusedUri,
    });

    const text = updateSudo.mock.calls[0][0];
    expect(text).toContain(
      `<http://mu.semte.ch/vocabularies/ext/reusesReport> <${reusedUri}>`,
    );
    expect(text).toContain(`<http://purl.org/dc/terms/subject> <${SUBJECT}>`);
    expect(text).toContain(
      `<http://www.w3.org/ns/prov#wasDerivedFrom> <${SOURCE}>`,
    );
    expect(text).toContain(`<${SHACL}conforms> "false"^^<${XSD_BOOLEAN}>`);
    expect(text).toContain('fetchFailed> "true"');
    // Nothing was generated: no JSON, shapes or duration.
    expect(text).not.toContain('libDecisionValidationJSON');
    expect(text).not.toContain('sourceShape');
    expect(text).not.toContain('validationDurationMs');
  });

  test('refuses to store when there is no report and no reuse', async () => {
    updateSudo.mockClear();
    await expect(
      storeReport(undefined, {
        subject: SUBJECT,
        source: SOURCE,
        conforms: true,
      }),
    ).rejects.toThrow(`No report to store for ${SUBJECT}.`);
    expect(updateSudo).not.toHaveBeenCalled();
  });
});
