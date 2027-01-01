import Joi from 'joi';
import pc from 'picocolors';
import logSymbols from 'log-symbols';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const IDEMPOTENT_METHODS = ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE'];
const RETRYABLE_STATUS_CODES = [408, 425, 429, 500, 502, 503, 504];

const isIdempotentMethod = (method) => {
    if (!method) {
        return true;
    }
    return IDEMPOTENT_METHODS.includes(String(method).toUpperCase());
};

const parseRetryAfter = (header) => {
    if (!header) {
        return null;
    }
    const value = Array.isArray(header) ? header[0] : header;
    if (typeof value !== 'string') {
        return null;
    }
    const seconds = Number(value);
    if (!Number.isNaN(seconds) && seconds >= 0) {
        return seconds * 1000;
    }
    const date = Date.parse(value);
    if (!Number.isNaN(date)) {
        const diff = date - Date.now();
        if (diff > 0) {
            return diff;
        }
    }
    return null;
};

const getRetryDelay = (opts, attempt, response) => {
    const base = opts.retryDelay || 250;
    if (response && response.headers) {
        const retryAfter = parseRetryAfter(response.headers.get ? response.headers.get('retry-after') : response.headers['retry-after']);
        if (retryAfter !== null) {
            return Math.max(retryAfter, base);
        }
    }
    const jitter = Math.floor(Math.random() * Math.min(base, 100));
    return base * (attempt + 1) + jitter;
};

const shouldRetryResponse = (opts, response) => {
    if (!response) {
        return false;
    }
    if (opts.retryOnStatus === false) {
        return false;
    }
    return RETRYABLE_STATUS_CODES.includes(response.status);
};

/**
 * Check uri
 */
export const checkUri = (s) => {
    if (typeof s !== 'string' || !/^https?:\/\//.test(s)) {
        return false;
    }
    try {
        const url = new URL(s);
        return Boolean(url.hostname);
    } catch (e) {
        return false;
    }
};

const buildRequestBody = (task) => {
    if (task.form) {
        return new URLSearchParams(task.form).toString();
    }
    return task.body;
};

/**
 * Do the request with native fetch.
 * Retries on transport errors and retryable status codes when `opts.retries` is set.
 */
export const caller = async (opts) => {
    if (!opts || !opts.uri) {
        throw new Error('undefined is not a valid uri or options object.');
    }
    const start = Date.now();
    const maxRetries = typeof opts.retries === 'number' ? opts.retries : 0;
    const maxAttempts = maxRetries + 1;
    const allowUnsafeRetry = opts.retryUnsafe === true;
    const idempotent = isIdempotentMethod(opts.method);
    let lastError;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
            const response = await fetch(opts.uri, {
                method: opts.method,
                headers: opts.headers,
                body: buildRequestBody(opts),
                signal: AbortSignal.timeout(opts.timeout || opts.globalTimeout || 30000)
            });
            if (attempt < maxAttempts - 1 && shouldRetryResponse(opts, response) && (idempotent || allowUnsafeRetry)) {
                const delay = getRetryDelay(opts, attempt, response);
                await new Promise((resolve) => setTimeout(resolve, delay));
                continue;
            }
            const body = await response.text();
            const headers = {};
            response.headers.forEach((value, key) => {
                headers[key.toLowerCase()] = value;
            });
            return {
                statusCode: response.status,
                headers,
                body,
                num: opts.num,
                reqend: Date.now(),
                request: { host: new URL(opts.uri).host },
                requestTime: Math.round(Date.now() - start)
            };
        } catch (err) {
            lastError = err;
            if (attempt < maxAttempts - 1 && (idempotent || allowUnsafeRetry)) {
                const delay = getRetryDelay(opts, attempt, null);
                await new Promise((resolve) => setTimeout(resolve, delay));
            } else if (attempt < maxAttempts - 1) {
                throw err;
            }
        }
    }
    throw lastError;
};

/**
 * Copy retry/timeout settings onto a task.
 * Per-rule values win over the factory-wide defaults from `opts`.
 */
const applyRequestDefaults = (options, value, defaults = {}) => {
    const timeout = typeof value.timeout === 'number' ? value.timeout : defaults.timeout;
    if (typeof timeout === 'number') {
        options.timeout = timeout;
    }
    const retries = typeof value.retries === 'number' ? value.retries : defaults.retries;
    if (typeof retries === 'number') {
        options.retries = retries;
    }
    const retryDelay = typeof value.retryDelay === 'number' ? value.retryDelay : defaults.retryDelay;
    if (typeof retryDelay === 'number') {
        options.retryDelay = retryDelay;
    }
    if (value.retryUnsafe === true || (value.retryUnsafe === undefined && defaults.retryUnsafe === true)) {
        options.retryUnsafe = true;
    }
    if (value.retryOnStatus === false || (value.retryOnStatus === undefined && defaults.retryOnStatus === false)) {
        options.retryOnStatus = false;
    }
    return options;
};

/**
 * Build a single task
 */
const buildTask = (num, value, defaults = {}) => {
    const options = {};
    options.num = num;
    options.method = 'GET';
    if (value.method) {
        options.method = value.method.toUpperCase();
        if (METHODS.indexOf(options.method) === -1) {
            options.method = false;
        }
    }
    if (value.uri) {
        options.uri = value.uri;
        if (!checkUri(options.uri)) {
            options.uri = false;
        }
    }
    if (value.body) {
        options.body = value.body;
    }
    if (value.form) {
        options.form = value.form;
    }
    if (value.headers) {
        options.headers = value.headers;
    }
    if (value.response) {
        options.response = value.response;
    }
    return applyRequestDefaults(options, value, defaults);
};

/**
 * Build the tasks, make some checks and skip wrong data
 */
export const buildTasks = (opts, rules) => {
    let options;
    const tasks = {
        groups: [],
        singles: []
    };
    rules.forEach((value, key) => {
        if (value.group) {
            const label = 'g' + (tasks.groups.length + 1);
            const group = {
                name: value.name,
                key: value.key,
                tasks: []
            };
            value.group.forEach((gvalue, gkey) => {
                options = buildTask(label + '-' + (gkey + 1), gvalue, opts);
                if (options.method && options.uri) {
                    group.tasks.push(options);
                } else if (opts.output === 'print') {
                    console.log(logSymbols.error,
                        pc.red('SKIP'),
                        value.method,
                        value.uri);
                }
            });
            tasks.groups.push(group);
        } else {
            options = buildTask(key + 1, value, opts);
            if (options.method && options.uri) {
                tasks.singles.push(options);
            } else if (opts.output === 'print') {
                console.log(logSymbols.error,
                    pc.red('SKIP'),
                    value.method,
                    value.uri);
            }
        }
    });
    return tasks;
};

/**
 * Resolve a JSON Pointer `$ref` (e.g. `#/components/schemas/Pet`) inside the document.
 */
const resolveRef = (doc, ref) => {
    if (typeof ref !== 'string' || !ref.startsWith('#')) {
        return undefined;
    }
    const parts = ref.replace(/^#\//, '').split('/')
        .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
    let current = doc;
    for (const part of parts) {
        if (current == null || typeof current !== 'object') {
            return undefined;
        }
        current = current[part];
    }
    return current;
};

/**
 * If the value is a `$ref`, resolve it inside the document.
 */
const maybeRef = (doc, value) => {
    if (value && typeof value === 'object' && value.$ref) {
        return resolveRef(doc, value.$ref);
    }
    return value;
};

/**
 * Build tasks from an OpenAPI document.
 * Supports Swagger 2.0 (`host`/`basePath`/`produces`, `examples`) and
 * OpenAPI 3 (`servers`, `content`, `examples`, `$ref` resolution) —
 * examples are required to work.
 */
export const buildOpenApiTasks = (doc, defaults = {}) => {
    const tasks = { groups: [], singles: [] };
    if (!doc || !doc.paths || typeof doc.paths !== 'object') {
        return tasks;
    }
    const isOas3 = Boolean(doc.openapi);
    let host = 'http://localhost:4000';
    if (isOas3 && Array.isArray(doc.servers) && doc.servers.length && doc.servers[0].url) {
        host = doc.servers[0].url.replace(/\/$/, '');
    } else if (!isOas3) {
        const scheme = Array.isArray(doc.schemes) && doc.schemes.length ? doc.schemes[0] : 'http';
        if (doc.host) {
            host = `${scheme}://${doc.host}`;
        }
        if (doc.basePath) {
            host += doc.basePath;
        }
    }
    let num = 1;
    for (const uriPath of Object.keys(doc.paths)) {
        const pathItem = maybeRef(doc, doc.paths[uriPath]);
        if (!pathItem || typeof pathItem !== 'object') {
            continue;
        }
        const pathParams = (pathItem.parameters || [])
            .map((p) => maybeRef(doc, p))
            .filter((p) => p && p.in);
        for (const method of Object.keys(pathItem)) {
            if (['parameters', 'servers', 'summary', 'description', '$ref'].includes(method)) {
                continue;
            }
            const operation = maybeRef(doc, pathItem[method]);
            if (!operation || !operation.responses) {
                continue;
            }
            const params = [...pathParams, ...((operation.parameters || [])
                .map((p) => maybeRef(doc, p))
                .filter((p) => p && p.in))];
            for (const status of Object.keys(operation.responses)) {
                const response = maybeRef(doc, operation.responses[status]);
                if (!response) {
                    continue;
                }
                const task = {
                    num,
                    method: method.toUpperCase(),
                    headers: {
                        'Content-Type': 'application/json',
                        Accept: 'application/json'
                    }
                };
                let uri = uriPath;
                params.filter((p) => p.in === 'path').forEach((p) => {
                    const example = isOas3 ? exampleFor(doc, p) : p.example;
                    if (example !== undefined) {
                        uri = uri.replace(`{${p.name}}`, String(example));
                    }
                });
                const queryParam = params.find((p) => p.in === 'query' && p.name);
                if (queryParam && !uri.includes('?')) {
                    uri += `?${queryParam.name}`;
                }
                task.uri = host + uri;

                if (isOas3) {
                    const contentType = mediaType(response.content);
                    task.response = { statuscode: Number(status) };
                    if (contentType) {
                        const data = exampleFor(doc, response.content[contentType]);
                        task.response.headers = { contenttype: contentType };
                        if (data !== undefined) {
                            task.response.data = data;
                        }
                    }
                    const requestBody = maybeRef(doc, operation.requestBody);
                    if (requestBody && requestBody.content) {
                        const bodyType = mediaType(requestBody.content);
                        if (bodyType) {
                            const bodyExample = exampleFor(doc, requestBody.content[bodyType]);
                            if (bodyExample !== undefined) {
                                task.body = typeof bodyExample === 'string'
                                    ? bodyExample
                                    : JSON.stringify(bodyExample);
                                task.headers['Content-Type'] = bodyType;
                            }
                        }
                    }
                } else {
                    const bodyParam = params.find((p) => p.in === 'body');
                    if (bodyParam && bodyParam.example) {
                        task.body = JSON.stringify(bodyParam.example);
                    }
                    let data = response.example;
                    if (response.examples && response.examples['application/json']) {
                        data = response.examples['application/json'];
                    }
                    const produces = (pathItem.produces && pathItem.produces[0]) ||
                        (doc.produces && doc.produces[0]) ||
                        'application/json';
                    task.response = {
                        statuscode: Number(status),
                        headers: { contenttype: produces },
                        data
                    };
                }
                applyRequestDefaults(task, task, defaults);
                tasks.singles.push(task);
                num += 1;
            }
        }
    }
    return tasks;
};

const mediaType = (content) => {
    if (!content || typeof content !== 'object') {
        return undefined;
    }
    const keys = Object.keys(content);
    return keys.length ? keys[0] : undefined;
};

const exampleFor = (doc, schema) => {
    if (schema && schema.example !== undefined) {
        return schema.example;
    }
    if (schema && schema.examples) {
        const keys = Object.keys(schema.examples);
        if (keys.length) {
            const example = schema.examples[keys[0]];
            return example && example.value !== undefined ? example.value : example;
        }
    }
    if (schema && schema.schema) {
        const resolved = maybeRef(doc, schema.schema);
        return exampleFor(doc, resolved);
    }
    return undefined;
};

/**
 * Fill results with matching tasks and responses
 */
export const fillResults = (tasks, responses) => {
    const results = [];
    for (let i = 0, singleLength = tasks.singles.length; i < singleLength; i++) {
        const response = responses.find(o => o.num === tasks.singles[i].num);
        if (response) {
            const requestTime = Math.round((response.reqend - tasks.singles[i].reqstart));
            response.requestTime = requestTime;
            results.push({ task: tasks.singles[i], result: response });
        }
    }
    return results;
};

/**
 * Set the common output
 * @param {Object} value
 */
export const setCommonOutput = (value) => {
    const msgPart = ' is not equal ';
    if (value.output.msg === undefined) {
        value.output.msg = [];
    }
    // Status code
    if (value.task.response.statuscode) {
        if (value.task.response.statuscode !== value.result.statusCode) {
            value.output.msg.push(value.task.response.statuscode + msgPart + value.result.statusCode);
        }
    }
    // Host
    if (value.task.response.host) {
        if (value.task.response.host !== value.result.request.host) {
            value.output.msg.push(value.task.response.host + msgPart + value.result.request.host);
        }
    }
    // Time
    if (value.task.response.time) {
        if (value.task.response.time < value.result.requestTime) {
            value.output.msg.push(value.result.requestTime + ' greater than ' + value.task.response.time);
        }
    }
    // Headers
    if (value.task.response.headers) {
        // Contenttype
        if (value.task.response.headers.contenttype) {
            if (value.task.response.headers.contenttype !== value.result.headers['content-type']) {
                value.output.msg.push(value.task.response.headers.contenttype + msgPart + value.result.headers['content-type']);
            }
        }
        // Contentlength
        if (value.task.response.headers.contentlength) {
            if (value.task.response.headers.contentlength !== value.result.headers['content-length']) {
                value.output.msg.push(value.task.response.headers.contentlength + msgPart + value.result.headers['content-length']);
            }
        }
        // Server
        if (value.task.response.headers.server) {
            if (value.task.response.headers.server !== value.result.headers.server) {
                value.output.msg.push(value.task.response.headers.server + msgPart + value.result.headers.server);
            }
        }
        // Cachecontrol
        if (value.task.response.headers.cachecontrol) {
            if (value.task.response.headers.cachecontrol !== value.result.headers['cache-control']) {
                value.output.msg.push(value.task.response.headers.cachecontrol + msgPart + value.result.headers['cache-control']);
            }
        }
    }
    // Body
    if (value.task.response.data) {
        let resultBody = value.result.body;
        const mediaType = value.result.headers?.['content-type']?.split(';', 1)[0].trim().toLowerCase();
        if (mediaType === 'application/json') {
            try {
                if (value.result.body) {
                    resultBody = JSON.parse(value.result.body);
                }
            } catch (e) {
                value.output.msg.push('parse error');
            }
        }

        if (value.task.response.regex) {
            try {
                const re = new RegExp(value.task.response.data);
                if (!re.exec(value.result.body)) {
                    value.output.msg.push(`${value.result.body} not includes ${value.task.response.data}`);
                }
            } catch (e) {
                value.output.msg.push(`invalid regex: ${value.task.response.data}`);
            }
        } else if (value.task.response.schema) {
            const schema = typeof value.task.response.data === 'string'
                ? Joi.any().valid(value.task.response.data)
                : value.task.response.data;
            const result = schema.validate(resultBody);
            if (result.error) {
                value.output.msg.push(result.error.details[0].message);
            }
        } else {
            if (typeof resultBody === 'object') {
                if (typeof value.task.response.data === 'string') {
                    try {
                        const requestBody = JSON.parse(value.task.response.data);
                        if (JSON.stringify(requestBody) !== JSON.stringify(resultBody)) {
                            value.output.msg.push(value.task.response.data + msgPart + value.result.body);
                        }
                    } catch (e) {
                        value.output.msg.push('parse error');
                    }
                } else {
                    if (JSON.stringify(value.task.response.data) !== JSON.stringify(resultBody)) {
                        value.output.msg.push(JSON.stringify(value.task.response.data) + msgPart + value.result.body);
                    }
                }
            } else {
                if (value.task.response.data !== value.result.body) {
                    value.output.msg.push(value.task.response.data + msgPart + value.result.body);
                }
            }
        }
    }
    return value;
};

/**
 * Set the output property of the results object
 */
export const setOutputs = (results) => {
    results.forEach((value) => {
        value.output = { msg: [] };
        if (value.result && value.result.error) {
            value.output.pass = false;
            value.output.msg.push(value.result.error);
        } else if (value.task.response) {
            value.output.pass = false;
            setCommonOutput(value);
            if (value.output.msg.length === 0) {
                value.output.pass = true;
            }
        }
    });
    return results;
};

/**
 * Set the output property of the group results object
 */
export const setGroupOutputs = (groups) => {
    groups.forEach((group) => {
        group.tasks.forEach((item) => {
            item.output = { msg: [] };
            if (item.result && item.result.error) {
                item.output.pass = false;
                item.output.msg.push(item.result.error);
            } else if (item.task.response) {
                item.output.pass = false;
                setCommonOutput(item);
                if (item.output.msg.length === 0) {
                    item.output.pass = true;
                }
            }
        });
    });
    return groups;
};
