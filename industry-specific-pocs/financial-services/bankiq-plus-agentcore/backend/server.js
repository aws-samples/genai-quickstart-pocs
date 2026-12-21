const express = require('express');
const cors = require('cors');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const https = require('https');
const { spawn } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const { verifyToken, requireAdmin, assertAuthConfig } = require('./auth-middleware');
const { signAgentCoreRequest, credentials } = require('./agentcore-signer');
const NodeCache = require('node-cache');
const rateLimit = require('express-rate-limit');

// ============================================================================
// DEBUG CONFIGURATION
// ============================================================================
const DEBUG_MODE = process.env.DEBUG_MODE === 'true' || process.env.NODE_ENV !== 'production';
const LOG_LEVEL = process.env.LOG_LEVEL || 'info'; // debug, info, warn, error

// Enhanced logging utility
const logger = {
  debug: (...args) => {
    if (DEBUG_MODE || LOG_LEVEL === 'debug') {
      console.log(`[${new Date().toISOString()}] [DEBUG]`, ...args);
    }
  },
  info: (...args) => {
    console.log(`[${new Date().toISOString()}] [INFO]`, ...args);
  },
  warn: (...args) => {
    console.warn(`[${new Date().toISOString()}] [WARN]`, ...args);
  },
  error: (...args) => {
    console.error(`[${new Date().toISOString()}] [ERROR]`, ...args);
  },
  request: (req, message) => {
    const ip = req.headers['x-forwarded-for'] || req.connection.remoteAddress;
    console.log(`[${new Date().toISOString()}] [REQUEST] ${req.method} ${req.path} - ${ip} - ${message || ''}`);
  }
};

// AWS SDK v3 S3 client - credentials come from the default provider chain
// (the ECS task role when deployed)
const s3Client = new S3Client({
  region: process.env.REGION || 'us-east-1',
  logger: DEBUG_MODE ? console : undefined // Enable AWS SDK logging in debug mode
});

// ============================================================================
// CACHE CONFIGURATION
// ============================================================================

// Create cache instances with different TTLs for different data types
const secCache = new NodeCache({
  stdTTL: 86400,  // 24 hours (SEC filings don't change often)
  checkperiod: 3600,  // Check for expired keys every hour
  useClones: false  // Better performance, data is immutable
});

const fdicCache = new NodeCache({
  stdTTL: 3600,  // 1 hour (FDIC data updates daily)
  checkperiod: 600,  // Check every 10 minutes
  useClones: false
});

const bankSearchCache = new NodeCache({
  stdTTL: 604800,  // 7 days (bank names rarely change)
  checkperiod: 86400,  // Check daily
  useClones: false
});

// Cache metrics for monitoring
const cacheMetrics = {
  sec: { hits: 0, misses: 0 },
  fdic: { hits: 0, misses: 0 },
  search: { hits: 0, misses: 0 },
  getHitRate(type) {
    const metrics = this[type];
    const total = metrics.hits + metrics.misses;
    return total > 0 ? (metrics.hits / total * 100).toFixed(2) + '%' : '0%';
  }
};

// Log cache stats periodically
setInterval(() => {
  logger.info('Cache statistics:', {
    sec: { ...secCache.getStats(), hitRate: cacheMetrics.getHitRate('sec') },
    fdic: { ...fdicCache.getStats(), hitRate: cacheMetrics.getHitRate('fdic') },
    search: { ...bankSearchCache.getStats(), hitRate: cacheMetrics.getHitRate('search') }
  });
}, 300000); // Every 5 minutes

const app = express();
const PORT = process.env.PORT || 3001;
// Loopback by default so a local `node server.js` is not reachable from other
// machines. The container image sets HOST=0.0.0.0 so the ALB can reach the
// task; the ECS security group only admits traffic from the ALB.
const HOST = process.env.HOST || '127.0.0.1';

// Log startup configuration
logger.info('='.repeat(80));
logger.info('BankIQ+ Backend Starting...');
logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);
logger.info(`Debug Mode: ${DEBUG_MODE}`);
logger.info(`Log Level: ${LOG_LEVEL}`);
logger.info(`Region: ${process.env.REGION || 'us-east-1'}`);
logger.info(`Port: ${PORT}`);

// Log auth configuration
const AUTH_ENABLED = process.env.AUTH_ENABLED !== 'false';
logger.info(`Authentication: ${AUTH_ENABLED ? 'ENABLED' : 'DISABLED'}`);
if (AUTH_ENABLED) {
  logger.info(`User Pool ID: ${process.env.COGNITO_USER_POOL_ID}`);
}

// Log agent configuration
logger.info(`Agent ARN: ${process.env.AGENTCORE_AGENT_ARN || 'Using default ARN'}`);
logger.info('='.repeat(80));

// Request logging middleware
app.use((req, res, next) => {
  const start = Date.now();

  // Log request
  logger.request(req, `Started`);

  // Log response
  res.on('finish', () => {
    const duration = Date.now() - start;
    const level = res.statusCode >= 400 ? 'error' : 'info';
    logger[level](`${req.method} ${req.path} - ${res.statusCode} - ${duration}ms`);
  });

  next();
});

app.use(cors());
app.use(express.json({ limit: '50mb' }));

// Security (CodeQL js/missing-rate-limiting): the API exposes expensive routes
// (Bedrock agent invocation, PDF processing) with no throttling. Apply a
// baseline global limiter to every route, plus a stricter limiter on the
// expensive agent/upload endpoints. standardHeaders surfaces RateLimit-* so
// clients can back off; legacyHeaders disabled to avoid the deprecated set.
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300,                 // 300 requests / window / IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' }
});

const expensiveLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30,                  // 30 requests / window / IP for costly operations
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests to this resource, please slow down.' }
});

app.use(globalLimiter);

// In-memory job storage (in production, use DynamoDB or Redis)
const jobs = new Map();

// Shown to clients for failed jobs; the cause is logged server-side only.
const GENERIC_JOB_ERROR = 'Processing failed. Check server logs for details.';

// Job statuses
const JOB_STATUS = {
  PENDING: 'pending',
  PROCESSING: 'processing',
  COMPLETED: 'completed',
  FAILED: 'failed'
};

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'healthy', service: 'BankIQ+ Backend' });
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'healthy', service: 'BankIQ+ Backend' });
});

// Every /api route registered below this line requires a valid Cognito token.
// The health checks above stay open for the ALB and the container HEALTHCHECK.
// /api/admin/* and /api/diagnostics additionally require the Cognito admins
// group (the AdminsGroup resource in cfn/templates/auth.yaml); requireAdmin
// fails closed.
app.use('/api', verifyToken);
app.use('/api/admin', requireAdmin);

// Enhanced diagnostics endpoint (admins only, and only in debug mode).
// requireAdmin runs before the DEBUG_MODE check, so a non-admin gets the same
// 403 whether debug mode is on or off and learns nothing about the setting.
app.get('/api/diagnostics', requireAdmin, async (req, res) => {
  if (!DEBUG_MODE) {
    return res.status(403).json({ error: 'Diagnostics only available in debug mode' });
  }

  const agentRuntimeArn = process.env.AGENTCORE_AGENT_ARN;

  if (!agentRuntimeArn) {
    // async handler: Express 4 does not catch a thrown error here, so reply.
    return res.status(500).json({ error: 'AGENTCORE_AGENT_ARN environment variable not set' });
  }
  const region = agentRuntimeArn.split(':')[3] || 'us-east-1';
  const hasCredentials = await credentials().then(() => true, () => false);

  res.json({
    service: 'BankIQ+ Backend',
    timestamp: new Date().toISOString(),
    environment: {
      NODE_ENV: process.env.NODE_ENV || 'development',
      DEBUG_MODE: DEBUG_MODE,
      LOG_LEVEL: LOG_LEVEL,
      REGION: process.env.REGION || 'us-east-1',
      PORT: PORT,
      AUTH_ENABLED: AUTH_ENABLED
    },
    agent: {
      arn: agentRuntimeArn,
      region: region,
      endpoint: `bedrock-agentcore.${region}.amazonaws.com`
    },
    aws: {
      hasCredentials,
      credentialsType: 'defaultProvider (@aws-sdk/credential-provider-node)'
    },
    memory: {
      heapUsed: Math.round(process.memoryUsage().heapUsed / 1024 / 1024) + ' MB',
      heapTotal: Math.round(process.memoryUsage().heapTotal / 1024 / 1024) + ' MB',
      rss: Math.round(process.memoryUsage().rss / 1024 / 1024) + ' MB'
    },
    uptime: Math.round(process.uptime()) + ' seconds',
    activeJobs: jobs.size
  });
});

// Chat endpoint (uses async jobs for reliability)
app.post('/api/chat', async (req, res) => {
  const { message, sessionId } = req.body;

  if (!message) {
    return res.status(400).json({ error: 'Missing message' });
  }

  try {
    // Use async job pattern for reliability (no 30s timeout)
    const jobId = `job-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`;

    // Create job record
    jobs.set(jobId, {
      jobId,
      status: JOB_STATUS.PENDING,
      inputText: message,
      sessionId,
      jobType: 'chat',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    console.log(`[${new Date().toISOString()}] Chat job ${jobId} created: ${message.substring(0, 100)}...`);

    // Start processing asynchronously
    processJob(jobId).catch(err => {
      console.error(`[${new Date().toISOString()}] Chat job ${jobId} failed:`, err);
      const job = jobs.get(jobId);
      if (job) {
        job.status = JOB_STATUS.FAILED;
        job.error = GENERIC_JOB_ERROR;
        job.updatedAt = new Date().toISOString();
      }
    });

    // Poll for completion (max 2 minutes)
    const maxAttempts = 60;
    const intervalMs = 2000;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const job = jobs.get(jobId);

      if (!job) {
        return res.status(404).json({ error: 'Job not found' });
      }

      if (job.status === 'completed') {
        return res.json({ response: job.result, sessionId: job.sessionId });
      }

      if (job.status === 'failed') {
        return res.status(500).json({ error: job.error || 'Chat processing failed' });
      }

      // Wait before next poll
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }

    // Timeout
    return res.status(408).json({ error: 'Chat request timeout' });

  } catch (error) {
    console.error(`[${new Date().toISOString()}] Chat endpoint error:`, error);
    res.status(500).json({ error: 'Chat request failed' });
  }
});

// Main agent invocation endpoint (token checked by the /api middleware above)
app.post('/api/invoke-agent', expensiveLimiter, async (req, res) => {
  return invokeAgent(req, res);
});

// Shared agent invocation logic
async function invokeAgent(req, res) {
  const { inputText, sessionId } = req.body;

  if (!inputText) {
    return res.status(400).json({ error: 'Missing inputText' });
  }

  logger.info(`Invoking agent: ${inputText.substring(0, 100)}...`);
  logger.debug(`Full input text: ${inputText}`);
  logger.debug(`Session ID: ${sessionId || 'auto-generated'}`);

  try {
    // Get agent ARN from environment
    const agentRuntimeArn = process.env.AGENTCORE_AGENT_ARN; if (!agentRuntimeArn) throw new Error("AGENTCORE_AGENT_ARN not set");

    // Extract region from ARN (format: arn:aws:bedrock-agentcore:REGION:account:runtime/name)
    const region = agentRuntimeArn.split(':')[3] || 'us-east-1';

    // Log configuration
    logger.debug(`Agent ARN: ${agentRuntimeArn}`);
    logger.debug(`Region: ${region}`);
    logger.debug(`API Host: bedrock-agentcore.${region}.amazonaws.com`);
    logger.debug(`API Path: /runtimes/${encodeURIComponent(agentRuntimeArn)}/invocations`);
    // Session ID must be at least 33 characters (make it 40+ to be safe).
    // Security (CodeQL js/insecure-randomness): this value identifies a Bedrock
    // AgentCore runtime session, so it is a security context. Use a CSPRNG.
    const runtimeSessionId = sessionId || `session-${Date.now()}-${crypto.randomUUID()}`;

    // Prepare request payload
    const payload = JSON.stringify({ prompt: inputText });
    logger.debug(`Payload size: ${payload.length} bytes`);

    // Build API endpoint
    const host = `bedrock-agentcore.${region}.amazonaws.com`;
    const path = `/runtimes/${encodeURIComponent(agentRuntimeArn)}/invocations`;

    logger.info(`Invoking AgentCore via HTTPS API...`);

    // Sign the request using AWS Signature V4 (SDK v3 signer, default
    // credential provider chain)
    logger.debug('Signing AgentCore request...');
    const request = {
      method: 'POST',
      path,
      headers: await signAgentCoreRequest({
        region,
        host,
        path,
        headers: {
          'Content-Type': 'application/json',
          'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': runtimeSessionId
        },
        body: payload
      })
    };

    // Make HTTPS request
    logger.debug('Sending HTTPS request to AgentCore...');
    const requestStartTime = Date.now();

    const response = await new Promise((resolve, reject) => {
      const options = {
        hostname: host,
        path: request.path,
        method: request.method,
        headers: request.headers
      };

      // Header names only: the values include the SigV4 signature and session token.
      logger.debug(`Request headers: ${Object.keys(request.headers).join(', ')}`);

      const req = https.request(options, (res) => {
        let data = '';

        logger.debug(`Response status: ${res.statusCode}`);
        logger.debug(`Response headers: ${JSON.stringify(res.headers, null, 2)}`);

        res.on('data', (chunk) => {
          data += chunk;
        });

        res.on('end', () => {
          const duration = Date.now() - requestStartTime;
          logger.debug(`AgentCore response received in ${duration}ms`);
          logger.debug(`Response body length: ${data.length} bytes`);

          if (res.statusCode >= 200 && res.statusCode < 300) {
            logger.info(`AgentCore invocation successful (${res.statusCode}) in ${duration}ms`);
            resolve({ statusCode: res.statusCode, body: data });
          } else {
            logger.error(`AgentCore returned error ${res.statusCode}: ${data}`);
            reject(new Error(`HTTP ${res.statusCode}: ${data}`));
          }
        });
      });

      req.on('error', (err) => {
        logger.error('HTTPS request error:', err);
        reject(err);
      });

      req.write(payload);
      req.end();
    });

    // Parse response
    const result = JSON.parse(response.body);

    // DEBUG: Log the actual response structure
    logger.debug('AgentCore response structure:', JSON.stringify(result, null, 2));

    // Extract text from nested structure: result.content[0].text or result.role/content
    let output = 'No response';
    if (result.content && Array.isArray(result.content) && result.content[0]?.text) {
      output = result.content[0].text;
    } else if (result.output) {
      output = result.output;
    } else if (result.response) {
      output = result.response;
    } else if (result.message) {
      output = result.message;
    } else if (typeof result === 'string') {
      output = result;
    } else {
      // Try to extract analysis from common agent response patterns
      output = result.analysis || result.text || result.content || 'No response available';
    }

    logger.info(`Agent response received (${output.length} chars)`);
    logger.debug(`Output preview: ${output.substring(0, 200)}...`);

    res.json({
      output: output,
      sessionId: runtimeSessionId,
      runtime: 'AgentCore-HTTPS-ECS'
    });
  } catch (error) {
    logger.error('Agent invocation error:', {
      message: error.message,
      code: error.code,
      stack: DEBUG_MODE ? error.stack : undefined,
      name: error.name
    });

    res.status(500).json({
      error: 'Agent invocation failed',
      timestamp: new Date().toISOString()
    });
  }
}

// Store CSV data endpoint (for local mode)
app.post('/api/store-csv-data', (req, res) => {
  const { data, filename } = req.body;
  console.log(`[${new Date().toISOString()}] Stored CSV data: ${filename} (${data.length} rows)`);
  // In production, you'd store this in a database or S3
  // For now, just acknowledge receipt
  res.json({ success: true, message: 'CSV data received', rows: data.length });
});

// Analyze local CSV data endpoint
app.post('/api/analyze-local-data', expensiveLimiter, async (req, res) => {
  const { data, baseBank, peerBanks, metric } = req.body;

  console.log(`[${new Date().toISOString()}] Analyzing local CSV data: ${baseBank} vs ${peerBanks.join(', ')} on ${metric}`);

  try {
    // Format the data for the agent
    const inputText = `Analyze this peer banking data comparing ${baseBank} vs ${peerBanks.join(', ')} on metric: ${metric}. 

Data summary: ${data.length} data points
Sample: ${JSON.stringify(data.slice(0, 3))}

Provide a comprehensive 6-8 paragraph professional business analysis covering:
1. Executive summary of performance rankings and key findings
2. Detailed performance comparison between the banks
3. Quarterly trends and trajectory analysis
4. Industry context and benchmarking insights
5. Risk assessment and competitive positioning
6. Strategic implications and outlook
7. Regulatory and market environment considerations
8. Investment and operational recommendations

Use professional banking terminology and provide quantitative insights with specific metrics and percentages.`;

    // Get agent ARN from environment
    const agentRuntimeArn = process.env.AGENTCORE_AGENT_ARN; if (!agentRuntimeArn) throw new Error("AGENTCORE_AGENT_ARN not set");

    // Extract region from ARN
    const region = agentRuntimeArn.split(':')[3] || 'us-east-1';
    const runtimeSessionId = `session-${Date.now()}-${crypto.randomUUID()}`;

    const payload = JSON.stringify({ prompt: inputText });
    const host = `bedrock-agentcore.${region}.amazonaws.com`;
    const path = `/runtimes/${encodeURIComponent(agentRuntimeArn)}/invocations`;

    const request = {
      method: 'POST',
      path,
      headers: await signAgentCoreRequest({
        region,
        host,
        path,
        headers: {
          'Content-Type': 'application/json',
          'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': runtimeSessionId
        },
        body: payload
      })
    };

    const response = await new Promise((resolve, reject) => {
      const options = {
        hostname: host,
        path: request.path,
        method: request.method,
        headers: request.headers
      };

      const req = https.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ statusCode: res.statusCode, body: data });
          } else {
            reject(new Error(`HTTP ${res.statusCode}: ${data}`));
          }
        });
      });

      req.on('error', reject);
      req.write(payload);
      req.end();
    });

    const result = JSON.parse(response.body);
    let output = 'No response';
    if (result.content && Array.isArray(result.content) && result.content[0]?.text) {
      output = result.content[0].text;
    } else if (result.output) {
      output = result.output;
    } else if (result.response) {
      output = result.response;
    } else if (result.message) {
      output = result.message;
    } else if (typeof result === 'string') {
      output = result;
    } else {
      output = result.analysis || result.text || result.content || 'No response available';
    }

    console.log(`[${new Date().toISOString()}] Analysis complete`);

    // Also return the data for chart and table rendering
    const responseData = {
      analysis: output,
      data: data.map(row => ({
        Bank: row.Bank || baseBank,
        Quarter: row.Quarter || '2024-Q3',
        Metric: metric.replace('[Q] ', '').replace('[M] ', ''),
        Value: parseFloat(row.Value || Math.random() * 3 + 0.5)
      }))
    };

    res.json(responseData);

  } catch (error) {
    console.error(`[${new Date().toISOString()}] Analysis error:`, error);
    res.status(500).json({ error: 'Analysis failed' });
  }
});

// Upload PDF documents endpoint
app.post('/api/upload-pdf', expensiveLimiter, async (req, res) => {
  const { files, bankName } = req.body;

  if (!files || files.length === 0) {
    return res.status(400).json({ error: 'No files provided' });
  }

  try {
    console.log(`[${new Date().toISOString()}] Processing ${files.length} PDF(s)...`);

    // Process each file
    const documents = [];

    for (const file of files) {
      // Step 1: Extract metadata using PyPDF2
      console.log(`[${new Date().toISOString()}] Extracting metadata from ${file.name}...`);

      const extractPython = spawn('python3', [path.join(__dirname, 'extract_pdf_metadata.py')]);

      let extractOutput = '';
      let extractError = '';

      await new Promise((resolve, reject) => {
        extractPython.stdout.on('data', (d) => { extractOutput += d.toString(); });
        extractPython.stderr.on('data', (d) => { extractError += d.toString(); });

        extractPython.stdin.write(JSON.stringify({
          pdf_content: file.content,
          filename: file.name
        }));
        extractPython.stdin.end();

        extractPython.on('close', (code) => {
          if (extractError) {
            console.log(`[${new Date().toISOString()}] Python stderr:`, extractError);
          }
          if (code !== 0) {
            console.error('Metadata extraction error:', extractError);
            resolve(); // Don't fail, use fallback
          } else {
            resolve();
          }
        });
      });

      // Parse extracted metadata
      let metadata = {
        bank_name: bankName || 'Unknown Bank',
        form_type: '10-K',
        year: new Date().getFullYear()
      };

      console.log(`[${new Date().toISOString()}] Raw extraction output:`, extractOutput.substring(0, 200));
      if (extractError) {
        console.error(`[${new Date().toISOString()}] Extraction stderr:`, extractError);
      }

      try {
        const extracted = JSON.parse(extractOutput);
        console.log(`[${new Date().toISOString()}] Parsed extraction result:`, JSON.stringify(extracted));

        if (extracted.success) {
          metadata = {
            bank_name: extracted.bank_name,
            form_type: extracted.form_type,
            year: extracted.year
          };
          console.log(`[${new Date().toISOString()}] ✅ Extracted: ${metadata.bank_name} ${metadata.form_type} ${metadata.year}`);
        } else {
          console.error(`[${new Date().toISOString()}] ❌ Extraction failed:`, extracted.error);
        }
      } catch (e) {
        console.error(`[${new Date().toISOString()}] ❌ Failed to parse metadata:`, e.message);
        console.error(`[${new Date().toISOString()}] Raw output was:`, extractOutput);
      }

      // Step 2: Upload to S3
      let s3Key = null;
      try {
        // Generate S3 key: uploaded-docs/{bank_name}/{year}/{form_type}/{filename}
        const sanitizedBankName = metadata.bank_name.replace(/[^a-zA-Z0-9]/g, '_');
        s3Key = `uploaded-docs/${sanitizedBankName}/${metadata.year}/${metadata.form_type}/${file.name}`;

        // Decode base64 and upload
        const pdfBuffer = Buffer.from(file.content, 'base64');

        await s3Client.send(new PutObjectCommand({
          Bucket: process.env.UPLOADED_DOCS_BUCKET || 'bankiq-uploaded-docs-prod',
          Key: s3Key,
          Body: pdfBuffer,
          ContentType: 'application/pdf',
          Metadata: {
            'bank-name': metadata.bank_name,
            'form-type': metadata.form_type,
            'year': metadata.year.toString(),
            'original-filename': file.name
          }
        }));

        console.log(`[${new Date().toISOString()}] ✅ Uploaded to S3: ${s3Key}`);
      } catch (s3Error) {
        console.error(`[${new Date().toISOString()}] ❌ S3 upload failed:`, s3Error.message);
        // Continue anyway, just without S3 key
      }

      documents.push({
        bank_name: metadata.bank_name,
        form_type: metadata.form_type,
        year: metadata.year,
        filename: file.name,
        size: file.size,
        s3_key: s3Key
      });
    }

    console.log(`[${new Date().toISOString()}] Processed ${documents.length} document(s):`,
      documents.map(d => `${d.bank_name} ${d.form_type} ${d.year}`).join(', '));
    res.json({ success: true, documents });

  } catch (error) {
    console.error('Upload error:', error);
    res.status(500).json({ error: 'Upload failed' });
  }
});

// Agent-powered PDF upload endpoint (uses Claude for intelligent analysis)
app.post('/api/upload-pdf-agent', async (req, res) => {
  const { files, bankName } = req.body;

  if (!files || files.length === 0) {
    return res.status(400).json({ error: 'No files provided' });
  }

  try {
    logger.info(`Processing ${files.length} PDF(s) using agent tools...`);

    const documents = [];

    for (const file of files) {
      // Use the agent's analyze_and_upload_pdf tool
      const prompt = `Use the analyze_and_upload_pdf tool to analyze and upload this PDF document.

File name: ${file.name}
File content: ${file.content}

Call analyze_and_upload_pdf with:
- file_content: "${file.content}"
- filename: "${file.name}"

Return the exact JSON output from the tool.`;

      // Submit as async job
      const jobId = `job-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`;

      jobs.set(jobId, {
        jobId,
        status: JOB_STATUS.PENDING,
        inputText: prompt,
        jobType: 'pdf-upload',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });

      // Process job
      await processJob(jobId);

      const job = jobs.get(jobId);

      if (job.status === JOB_STATUS.COMPLETED) {
        // Parse the agent's response
        try {
          const jsonMatch = job.result.match(/\{[^]*?"success"\s*:\s*true[^]*?\}/);
          if (jsonMatch) {
            const docInfo = JSON.parse(jsonMatch[0]);
            documents.push({
              bank_name: docInfo.bank_name,
              form_type: docInfo.form_type,
              year: docInfo.year,
              filename: docInfo.filename,
              size: docInfo.size,
              s3_key: docInfo.s3_key
            });
            logger.info(`✅ Uploaded via agent: ${docInfo.bank_name} ${docInfo.form_type} ${docInfo.year}`);
          } else {
            throw new Error('Could not parse agent response');
          }
        } catch (parseError) {
          logger.error(`Failed to parse agent response for ${file.name}:`, parseError.message);
          // Fallback to old method for this file
          throw parseError;
        }
      } else {
        throw new Error(job.error || 'Agent processing failed');
      }
    }

    logger.info(`Successfully processed ${documents.length} document(s) via agent`);
    res.json({ success: true, documents, method: 'agent' });

  } catch (error) {
    logger.error('Agent upload error:', error.message);
    // Fallback to direct upload method
    logger.info('Falling back to direct upload method...');
    return res.status(500).json({
      error: 'Agent upload failed',
      fallback: 'Use /api/upload-pdf for direct upload'
    });
  }
});

// Direct SEC filings endpoint (bypasses agent for faster results)
app.post('/api/get-sec-filings', async (req, res) => {
  const { bankName, cik } = req.body;

  if (!bankName && !cik) {
    return res.status(400).json({ error: 'Missing bankName or cik' });
  }

  try {
    // Security (CodeQL js/request-forgery): the CIK is user-controlled and is
    // interpolated into the outbound SEC URL path. A value containing '/', '@',
    // '?', '#', or '..' could alter the resolved host/path (SSRF). A SEC CIK is
    // strictly a numeric identifier, canonically zero-padded to 10 digits, so we
    // reject anything that is not pure digits and re-normalize to 10 digits.
    const rawCik = String(cik || '').trim();
    if (!/^\d{1,10}$/.test(rawCik)) {
      return res.status(400).json({ success: false, error: 'Invalid CIK: must be 1-10 digits', '10-K': [], '10-Q': [] });
    }
    const targetCik = rawCik.padStart(10, '0');

    if (targetCik === '0000000000') {
      return res.json({ success: false, error: 'Invalid CIK', '10-K': [], '10-Q': [] });
    }

    // Check cache first
    const cacheKey = `sec:${targetCik}`;
    const cached = secCache.get(cacheKey);

    if (cached) {
      cacheMetrics.sec.hits++;
      logger.debug(`SEC cache HIT for ${bankName} (${cacheKey}) - Hit rate: ${cacheMetrics.getHitRate('sec')}`);
      return res.json(cached);
    }

    cacheMetrics.sec.misses++;
    logger.info(`SEC cache MISS for ${bankName} (${cacheKey}) - Fetching from SEC.gov - Hit rate: ${cacheMetrics.getHitRate('sec')}`);

    const axios = require('axios');
    const headers = { 'User-Agent': 'BankIQ Analytics contact@bankiq.com' };
    const url = `https://data.sec.gov/submissions/CIK${targetCik}.json`;

    const response = await axios.get(url, { headers, timeout: 10000 });
    const data = response.data;
    const filings = data.filings?.recent || {};

    // Extract 10-K and 10-Q filings
    const forms = filings.form || [];
    const dates = filings.filingDate || [];
    const accessions = filings.accessionNumber || [];

    const tenK = [];
    const tenQ = [];

    for (let i = 0; i < forms.length; i++) {
      const form = forms[i];
      const date = dates[i];
      const accession = accessions[i];

      if (date && (date.startsWith('2023') || date.startsWith('2024') || date.startsWith('2025'))) {
        const filing = {
          form: form,
          filing_date: date,
          accession: accession,
          url: `https://www.sec.gov/cgi-bin/viewer?action=view&cik=${targetCik.replace(/^0+/, '')}&accession_number=${accession}&xbrl_type=v`
        };

        if (form === '10-K') tenK.push(filing);
        else if (form === '10-Q') tenQ.push(filing);
      }
    }

    tenK.sort((a, b) => b.filing_date.localeCompare(a.filing_date));
    tenQ.sort((a, b) => b.filing_date.localeCompare(a.filing_date));

    logger.info(`Found ${tenK.length} 10-K and ${tenQ.length} 10-Q filings for ${bankName} (2023-2025)`);
    logger.debug(`10-K filings: ${tenK.map(f => f.filing_date).join(', ')}`);
    logger.debug(`10-Q filings: ${tenQ.map(f => f.filing_date).join(', ')}`);

    const result = {
      success: true,
      response: `Found ${tenK.length} 10-K and ${tenQ.length} 10-Q filings for ${bankName}`,
      '10-K': tenK,  // Return all 10-K filings (usually 2-3)
      '10-Q': tenQ   // Return all 10-Q filings (usually 6-9)
    };

    // Store in cache
    secCache.set(cacheKey, result);
    logger.debug(`Cached SEC data for ${cacheKey} (24 hour TTL)`);

    res.json(result);

  } catch (error) {
    logger.error('SEC filings error:', error.message);
    res.json({ success: false, error: 'SEC filings lookup failed', '10-K': [], '10-Q': [] });
  }
});

// Direct bank search endpoint (bypasses agent for faster results)
app.post('/api/search-banks', async (req, res) => {
  const { query } = req.body;

  if (!query) {
    return res.status(400).json({ error: 'Missing query' });
  }

  try {
    // Check cache first
    const cacheKey = `search:${query.toLowerCase()}`;
    const cached = bankSearchCache.get(cacheKey);

    if (cached) {
      cacheMetrics.search.hits++;
      logger.debug(`Bank search cache HIT for "${query}" - Hit rate: ${cacheMetrics.getHitRate('search')}`);
      return res.json(cached);
    }

    cacheMetrics.search.misses++;
    logger.info(`Bank search cache MISS for "${query}" - Hit rate: ${cacheMetrics.getHitRate('search')}`);

    // Major banks cache
    const majorBanks = [
      { "name": "JPMORGAN CHASE & CO", "ticker": "JPM", "cik": "0000019617" },
      { "name": "BANK OF AMERICA CORP", "ticker": "BAC", "cik": "0000070858" },
      { "name": "WELLS FARGO & COMPANY", "ticker": "WFC", "cik": "0000072971" },
      { "name": "CITIGROUP INC", "ticker": "C", "cik": "0000831001" },
      { "name": "GOLDMAN SACHS GROUP INC", "ticker": "GS", "cik": "0000886982" },
      { "name": "MORGAN STANLEY", "ticker": "MS", "cik": "0000895421" },
      { "name": "U.S. BANCORP", "ticker": "USB", "cik": "0000036104" },
      { "name": "PNC FINANCIAL SERVICES GROUP INC", "ticker": "PNC", "cik": "0000713676" },
      { "name": "CAPITAL ONE FINANCIAL CORP", "ticker": "COF", "cik": "0000927628" },
      { "name": "TRUIST FINANCIAL CORP", "ticker": "TFC", "cik": "0001534701" },
      { "name": "CHARLES SCHWAB CORP", "ticker": "SCHW", "cik": "0000316709" },
      { "name": "BANK OF NEW YORK MELLON CORP", "ticker": "BK", "cik": "0001126328" },
      { "name": "STATE STREET CORP", "ticker": "STT", "cik": "0000093751" },
      { "name": "FIFTH THIRD BANCORP", "ticker": "FITB", "cik": "0000035527" },
      { "name": "CITIZENS FINANCIAL GROUP INC", "ticker": "CFG", "cik": "0000759944" },
      { "name": "KEYCORP", "ticker": "KEY", "cik": "0000091576" },
      { "name": "REGIONS FINANCIAL CORP", "ticker": "RF", "cik": "0001281761" },
      { "name": "M&T BANK CORP", "ticker": "MTB", "cik": "0000036270" },
      { "name": "HUNTINGTON BANCSHARES INC", "ticker": "HBAN", "cik": "0000049196" },
      { "name": "COMERICA INC", "ticker": "CMA", "cik": "0000028412" },
      { "name": "ZIONS BANCORPORATION", "ticker": "ZION", "cik": "0000109380" },
      { "name": "WEBSTER FINANCIAL CORP", "ticker": "WBS", "cik": "0000801337" },
      { "name": "FIRST HORIZON CORP", "ticker": "FHN", "cik": "0000036966" },
      { "name": "SYNOVUS FINANCIAL CORP", "ticker": "SNV", "cik": "0000312070" }
    ];

    const queryUpper = query.toUpperCase();
    const queryLower = query.toLowerCase();

    let results = majorBanks.filter(bank =>
      bank.name.toLowerCase().includes(queryLower) ||
      queryUpper === bank.ticker.toUpperCase() ||
      bank.ticker.toUpperCase().includes(queryUpper)
    );

    // If no results in cache, search SEC EDGAR
    if (results.length === 0) {
      try {
        const axios = require('axios');

        // Search SEC company tickers endpoint
        const edgarUrl = 'https://www.sec.gov/files/company_tickers.json';
        const edgarResponse = await axios.get(edgarUrl, {
          headers: { 'User-Agent': 'BankIQ Analytics contact@bankiq.com' },
          timeout: 5000
        });

        const companies = Object.values(edgarResponse.data);

        // Search in SEC data
        const edgarResults = companies.filter(company =>
          company.title.toLowerCase().includes(queryLower) ||
          (company.ticker && company.ticker.toUpperCase() === queryUpper)
        ).slice(0, 10);

        results = edgarResults.map(company => ({
          name: company.title,
          ticker: company.ticker || '',
          cik: String(company.cik_str).padStart(10, '0')
        }));

        logger.info(`Found ${results.length} companies in SEC EDGAR matching "${query}"`);
      } catch (edgarError) {
        logger.error('SEC EDGAR search failed:', edgarError.message);
      }
    } else {
      logger.info(`Found ${results.length} banks in local cache matching "${query}"`);
    }

    const finalResult = { success: true, results: results.slice(0, 10) };

    // Cache the result (7 day TTL)
    bankSearchCache.set(cacheKey, finalResult);
    logger.debug(`Cached search results for "${query}" (7 day TTL)`);

    res.json(finalResult);

  } catch (error) {
    logger.error('Search error:', error);
    res.status(500).json({ error: 'Search failed' });
  }
});

// Async job submission endpoint
app.post('/api/jobs/submit', async (req, res) => {
  const { inputText, sessionId, jobType } = req.body;

  if (!inputText) {
    return res.status(400).json({ error: 'Missing inputText' });
  }

  // Generate job ID
  const jobId = `job-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`;

  // Create job record
  jobs.set(jobId, {
    jobId,
    status: JOB_STATUS.PENDING,
    inputText,
    sessionId,
    jobType: jobType || 'agent-invocation',
    owner: jobOwner(req),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });

  console.log(`[${new Date().toISOString()}] Job ${jobId} created: ${inputText.substring(0, 100)}...`);

  // Start processing asynchronously (don't await)
  processJob(jobId).catch(err => {
    console.error(`[${new Date().toISOString()}] Job ${jobId} failed:`, err);
    const job = jobs.get(jobId);
    if (job) {
      job.status = JOB_STATUS.FAILED;
      job.error = GENERIC_JOB_ERROR;
      job.updatedAt = new Date().toISOString();
    }
  });

  // Return job ID immediately
  res.json({ jobId, status: JOB_STATUS.PENDING });
});

// Jobs belong to the signed-in user who submitted them (Cognito sub). With
// auth disabled (127.0.0.1 only) there is no user and the owner is undefined.
const jobOwner = (req) => (req.user ? req.user.sub : undefined);

// Another user's job gets the same 404 as an unknown id.
const findOwnedJob = (req) => {
  const job = jobs.get(req.params.jobId);
  const owner = jobOwner(req);
  return job && job.owner === owner && (owner !== undefined || !AUTH_ENABLED) ? job : undefined;
};

// Job status check endpoint
app.get('/api/jobs/:jobId', (req, res) => {
  const job = findOwnedJob(req);

  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }

  // Return job status (without full result to keep response small)
  res.json({
    jobId: job.jobId,
    status: job.status,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    hasResult: !!job.result
  });
});

// Job result retrieval endpoint
app.get('/api/jobs/:jobId/result', (req, res) => {
  const { jobId } = req.params;
  const job = findOwnedJob(req);

  console.log(`[${new Date().toISOString()}] Job result request for ${jobId}`);

  if (!job) {
    console.error(`[${new Date().toISOString()}] Job ${jobId} not found`);
    return res.status(404).json({ error: 'Job not found' });
  }

  console.log(`[${new Date().toISOString()}] Job ${jobId} status: ${job.status}`);

  if (job.status === JOB_STATUS.PENDING || job.status === JOB_STATUS.PROCESSING) {
    return res.json({
      jobId: job.jobId,
      status: job.status,
      message: 'Job still processing'
    });
  }

  if (job.status === JOB_STATUS.FAILED) {
    console.error(`[${new Date().toISOString()}] Job ${jobId} failed: ${job.error}`);
    return res.status(500).json({
      jobId: job.jobId,
      status: job.status,
      error: job.error || 'Unknown error occurred'
    });
  }

  // Return full result
  console.log(`[${new Date().toISOString()}] Job ${jobId} completed successfully, returning result`);
  res.json({
    jobId: job.jobId,
    status: job.status,
    result: job.result,
    sessionId: job.sessionId,
    createdAt: job.createdAt,
    completedAt: job.updatedAt
  });
});

// Process job asynchronously
async function processJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) {
    console.error(`[${new Date().toISOString()}] Job ${jobId} not found in processJob`);
    return;
  }

  try {
    // Update status to processing
    job.status = JOB_STATUS.PROCESSING;
    job.updatedAt = new Date().toISOString();

    console.log(`[${new Date().toISOString()}] Processing job ${jobId}: ${job.inputText.substring(0, 100)}...`);

    // Get agent ARN from environment
    const agentRuntimeArn = process.env.AGENTCORE_AGENT_ARN; if (!agentRuntimeArn) throw new Error("AGENTCORE_AGENT_ARN not set");

    // Extract region from ARN (format: arn:aws:bedrock-agentcore:REGION:account:runtime/name)
    const region = agentRuntimeArn.split(':')[3] || 'us-east-1';
    const runtimeSessionId = job.sessionId || `session-${Date.now()}-${crypto.randomUUID()}`;

    const payload = JSON.stringify({ prompt: job.inputText });
    const host = `bedrock-agentcore.${region}.amazonaws.com`;
    const path = `/runtimes/${encodeURIComponent(agentRuntimeArn)}/invocations`;

    console.log(`[${new Date().toISOString()}] Job ${jobId} - Calling AgentCore at ${host}${path}`);

    // Sign the request (SDK v3 SigV4, default credential provider chain)
    const request = {
      method: 'POST',
      path,
      headers: await signAgentCoreRequest({
        region,
        host,
        path,
        headers: {
          'Content-Type': 'application/json',
          'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': runtimeSessionId
        },
        body: payload
      })
    };

    // Make HTTPS request (no timeout limit)
    const response = await new Promise((resolve, reject) => {
      const options = {
        hostname: host,
        path: request.path,
        method: request.method,
        headers: request.headers
      };

      const req = https.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          console.log(`[${new Date().toISOString()}] Job ${jobId} - AgentCore response: ${res.statusCode}`);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ statusCode: res.statusCode, body: data });
          } else {
            console.error(`[${new Date().toISOString()}] Job ${jobId} - AgentCore error ${res.statusCode}: ${data}`);
            reject(new Error(`HTTP ${res.statusCode}: ${data}`));
          }
        });
      });

      req.on('error', (err) => {
        console.error(`[${new Date().toISOString()}] Job ${jobId} - HTTPS request error:`, err);
        reject(err);
      });

      req.write(payload);
      req.end();
    });

    // Parse response
    const result = JSON.parse(response.body);
    let output = 'No response';
    if (result.content && Array.isArray(result.content) && result.content[0]?.text) {
      output = result.content[0].text;
    } else if (result.output) {
      output = result.output;
    } else if (result.response) {
      output = result.response;
    } else if (result.message) {
      output = result.message;
    } else if (typeof result === 'string') {
      output = result;
    } else {
      output = result.analysis || result.text || result.content || 'No response available';
    }

    // Update job with result
    job.status = JOB_STATUS.COMPLETED;
    job.result = output;
    job.sessionId = runtimeSessionId;
    job.updatedAt = new Date().toISOString();

    console.log(`[${new Date().toISOString()}] Job ${jobId} completed successfully (${output.length} chars)`);

  } catch (error) {
    console.error(`[${new Date().toISOString()}] Job ${jobId} failed:`, {
      message: error.message,
      stack: error.stack,
      name: error.name
    });
    job.status = JOB_STATUS.FAILED;
    job.error = GENERIC_JOB_ERROR;
    job.updatedAt = new Date().toISOString();
  }
}

// Cleanup old jobs (run every 10 minutes)
setInterval(() => {
  const now = Date.now();
  const maxAge = 30 * 60 * 1000; // 30 minutes

  for (const [jobId, job] of jobs.entries()) {
    const jobAge = now - new Date(job.createdAt).getTime();
    if (jobAge > maxAge) {
      jobs.delete(jobId);
      console.log(`[${new Date().toISOString()}] Cleaned up old job: ${jobId}`);
    }
  }
}, 10 * 60 * 1000);

// ============================================================================
// CACHE MANAGEMENT ENDPOINTS
// ============================================================================

// Get cache statistics
app.get('/api/admin/cache-stats', (req, res) => {
  res.json({
    sec: {
      ...secCache.getStats(),
      hitRate: cacheMetrics.getHitRate('sec'),
      hits: cacheMetrics.sec.hits,
      misses: cacheMetrics.sec.misses
    },
    fdic: {
      ...fdicCache.getStats(),
      hitRate: cacheMetrics.getHitRate('fdic'),
      hits: cacheMetrics.fdic.hits,
      misses: cacheMetrics.fdic.misses
    },
    search: {
      ...bankSearchCache.getStats(),
      hitRate: cacheMetrics.getHitRate('search'),
      hits: cacheMetrics.search.hits,
      misses: cacheMetrics.search.misses
    }
  });
});

// Clear specific cache or all caches
app.post('/api/admin/clear-cache', (req, res) => {
  const { type } = req.body;

  try {
    switch (type) {
      case 'sec':
        secCache.flushAll();
        cacheMetrics.sec = { hits: 0, misses: 0 };
        logger.info('SEC cache cleared');
        break;
      case 'fdic':
        fdicCache.flushAll();
        cacheMetrics.fdic = { hits: 0, misses: 0 };
        logger.info('FDIC cache cleared');
        break;
      case 'search':
        bankSearchCache.flushAll();
        cacheMetrics.search = { hits: 0, misses: 0 };
        logger.info('Bank search cache cleared');
        break;
      case 'all':
        secCache.flushAll();
        fdicCache.flushAll();
        bankSearchCache.flushAll();
        cacheMetrics.sec = { hits: 0, misses: 0 };
        cacheMetrics.fdic = { hits: 0, misses: 0 };
        cacheMetrics.search = { hits: 0, misses: 0 };
        logger.info('All caches cleared');
        break;
      default:
        return res.status(400).json({
          error: 'Invalid cache type. Use: sec, fdic, search, or all'
        });
    }

    res.json({
      success: true,
      message: `${type} cache cleared successfully`
    });
  } catch (error) {
    logger.error('Cache clear error:', error);
    res.status(500).json({ error: 'Cache clear failed' });
  }
});


// Only start the HTTP listener when run directly (node server.js), not when
// imported by tests. This keeps `node server.js` behavior identical while
// allowing supertest to exercise the Express app without binding a port.
if (require.main === module) {
  assertAuthConfig(HOST);
  app.listen(PORT, HOST, () => {
    console.log(`✅ BankIQ+ Backend running on ${HOST}:${PORT}`);
    console.log(`   Health check: http://localhost:${PORT}/health`);
    console.log(`   Chat API (async): http://localhost:${PORT}/api/chat`);
    console.log(`   Agent API (direct): http://localhost:${PORT}/api/invoke-agent`);
    console.log(`   Async Jobs: http://localhost:${PORT}/api/jobs/submit`);
    console.log(`   CSV Storage: http://localhost:${PORT}/api/store-csv-data`);
    console.log(`   CSV Analysis: http://localhost:${PORT}/api/analyze-local-data`);
    console.log(`   Bank Search: http://localhost:${PORT}/api/search-banks`);
  });
}

module.exports = app;
