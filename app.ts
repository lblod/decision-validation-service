// see https://github.com/mu-semtech/mu-javascript-template for more info

import { app, query, errorHandler } from 'mu';

app.get('/status', function (req, res) {
  res.send({
    status: 'ok',
  });
});

app.use(errorHandler);
