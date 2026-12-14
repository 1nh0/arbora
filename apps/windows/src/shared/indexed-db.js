// The caller supplies the schema. Opening a connection does not create any Arbora stores.
export function openDatabase(name, version, upgrade) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, version);
    let upgradeError;

    request.onupgradeneeded = (event) => {
      try {
        upgrade(request.result, request.transaction, event.oldVersion);
      } catch (error) {
        upgradeError = error;
        request.transaction.abort();
      }
    };
    request.onerror = () => reject(upgradeError ?? request.error);
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
  });
}

// Queue requests synchronously. If the callback returns a request, resolve with
// its result only after the whole transaction commits.
export function runTransaction(database, stores, mode, queue) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(stores, mode);
    let request;
    transaction.oncomplete = () => resolve(request?.result);
    transaction.onabort = () => reject(transaction.error ??
      new DOMException('IndexedDB transaction aborted', 'AbortError'));

    try {
      request = queue(transaction);
    } catch (error) {
      reject(error);
      transaction.abort();
    }
  });
}
