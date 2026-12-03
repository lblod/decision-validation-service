// see https://github.com/mu-semtech/mu-javascript-template for more info

import { app, errorHandler } from 'mu';
import { getResourceInfo } from './lib/resource';
import { fetchPublication, validateDocumentType } from './lib/validation';

app.get('/status', function (req, res) {
  res.send({
    status: 'ok',
  });
});

/* Validates the publication a resource was derived from.
   The resource's type (or, if it has no known type, the relation pointing to
   it) decides which shape it is validated against. The publication is fetched
   from the resource's prov:wasDerivedFrom URL.
   Query parameters:
   - uri: the resource to validate
*/
app.get('/validate', async function (req, res, next) {
  const uri = req.query.uri;

  if (!uri || typeof uri !== 'string') {
    return res.status(400).send({ message: 'Missing uri query parameter.' });
  }

  try {
    const info = await getResourceInfo(uri);

    if (!info.type) {
      return res.status(422).send({
        message: `Resource ${uri} cannot be validated: it has no known document type and no incoming heeftAgenda/heeftBesluitenlijst/heeftNotulen relation.`,
      });
    }

    if (!info.derivedFrom) {
      return res.status(422).send({
        message: `Resource ${uri} cannot be validated: it has no prov:wasDerivedFrom to fetch the publication from.`,
      });
    }

    const document = await fetchPublication(info.derivedFrom);
    const report = await validateDocumentType(document, info.type);

    return res.send(report);
  } catch (error) {
    console.error(
      `Validation of ${uri} failed:`,
      error instanceof Error ? error.stack : error,
    );
    return next(error);
  }
});

app.use(errorHandler);
