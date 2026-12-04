import { describe, expect, test, vi } from 'vitest';
import rdf from 'rdf-ext';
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

function reportWithDataset(): ValidationReport {
  const dataset = rdf.dataset([
    rdf.quad(
      rdf.namedNode('http://example.org/report'),
      rdf.namedNode(`${SHACL}conforms`),
      rdf.literal('false', rdf.namedNode(XSD_BOOLEAN)),
    ),
  ]);
  return {
    res: {
      classes: [],
      maturity: MaturityLevel.Niveau0,
      shaclReport: dataset,
    },
    errors: [
      { url: '#validationBlock-1', path: 'Document > titel', messages: ['x'] },
    ],
  };
}

describe('reportToJson', () => {
  test('serialises the SHACL dataset as Turtle and keeps the rest JSON', async () => {
    const report = reportWithDataset();
    const parsed = JSON.parse(await reportToJson(report));

    // The dataset's internal indexes must not leak into the JSON.
    expect(parsed.res.shaclReport).toContain(
      '<http://www.w3.org/ns/shacl#conforms> false',
    );
    expect(parsed.errors).toEqual(report.errors);
    expect(parsed.res.classes).toEqual([]);
    expect(parsed.res.maturity).toBe('Niveau 0');
  });

  test('leaves the report as JSON when there is no SHACL dataset', async () => {
    const report: ValidationReport = {
      res: { classes: [], maturity: MaturityLevel.Niveau0 },
      errors: [],
    };
    const parsed = JSON.parse(await reportToJson(report));
    expect(parsed.res).toEqual({
      classes: [],
      maturity: MaturityLevel.Niveau0,
    });
  });
});

describe('storeReport', () => {
  test('writes the report to the default graph with conforms, created and json', async () => {
    updateSudo.mockClear();
    const created = new Date('2026-12-04T10:20:30.000Z');

    const stored = await storeReport(reportWithDataset(), {
      subject: SUBJECT,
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
    await storeReport(reportWithDataset(), {
      subject: SUBJECT,
      conforms: true,
      graph: 'http://example.org/reports',
    });
    const text = updateSudo.mock.calls[0][0];
    expect(text).toContain('GRAPH <http://example.org/reports>');
    expect(text).toContain(`<${SHACL}conforms> "true"^^<${XSD_BOOLEAN}>`);
  });

  test('marks a fetch failure with ext:fetchFailed', async () => {
    updateSudo.mockClear();
    await storeReport(reportWithDataset(), {
      subject: SUBJECT,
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
    await storeReport(reportWithDataset(), {
      subject: SUBJECT,
      conforms: true,
    });
    const text = updateSudo.mock.calls[0][0];
    expect(text).not.toContain('fetchFailed');
    // The fetchFailed line is empty but leaves no dangling separator: the
    // predicate after it still starts with its own semicolon-terminated line.
    expect(text).toContain(`<${SHACL}conforms> "true"^^<${XSD_BOOLEAN}> ;\n`);
    expect(text).toContain('<http://purl.org/dc/terms/created> "');
  });
});
