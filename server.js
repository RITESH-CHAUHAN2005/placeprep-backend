const express = require("express");
const cors = require("cors");
const axios = require("axios");
const multer = require("multer");
const { PdfReader } = require("pdfreader");
const fs = require("fs");
const path = require("path");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const rateLimit = require("express-rate-limit");
const helmet = require("helmet");
const { z } = require("zod");
const FormData = require("form-data");
require("dotenv").config();

// Environment Validation
const requiredEnvVars = ["GROQ_API_KEY"];
const missingEnvVars = requiredEnvVars.filter(
  (envVar) => !process.env[envVar]
);

if (missingEnvVars.length > 0) {
  console.warn(
    `⚠️  WARNING: Missing environment variables: ${missingEnvVars.join(", ")}`
  );
  console.warn("⚠️  AI evaluation will return fallback responses.");
  console.warn("⚠️  Set these variables in your hosting platform to enable AI features.");
}

const upload = multer({ storage: multer.memoryStorage() });
const resumeAnalysisCache = new Map();
const JWT_SECRET = process.env.JWT_SECRET || "dev-secret-change-in-production";
const USERS_FILE = path.join(__dirname, "data", "users.json");
const JUDGE0_API_URL =
  process.env.JUDGE0_API_URL ||
  "https://judge0-ce.p.rapidapi.com/submissions?base64_encoded=false&wait=true";
const JUDGE0_API_HOST =
  process.env.JUDGE0_API_HOST || "judge0-ce.p.rapidapi.com";
const JUDGE0_API_KEY = process.env.JUDGE0_API_KEY || "";
const OCR_SPACE_API_URL =
  process.env.OCR_SPACE_API_URL || "https://api.ocr.space/parse/image";
const OCR_SPACE_API_KEY = process.env.OCR_SPACE_API_KEY || "helloworld";

function ensureUsersFile() {
  const dir = path.dirname(USERS_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE, "[]", "utf8");
}

function readUsers() {
  ensureUsersFile();
  try {
    return JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
  } catch {
    return [];
  }
}

function writeUsers(users) {
  ensureUsersFile();
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), "utf8");
}

function createToken(user) {
  return jwt.sign(
    { id: user.id, email: user.email, name: user.name, college: user.college },
    JWT_SECRET,
    { expiresIn: "7d" },
  );
}

function authMiddleware(req, res, next) {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Unauthorized" });

  try {
    req.user = jwt.verify(token, JWT_SECRET);
    return next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

function validateBody(schema, req, res) {
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: "Invalid request body",
      details: parsed.error.issues.map((i) => i.message),
    });
    return null;
  }
  return parsed.data;
}

const languageMap = {
  javascript: 63,
  python: 71,
  java: 62,
  cpp: 54,
};

const codingTestSuites = {
  1: {
    title: "Two Sum",
    functionName: "twoSum",
    expectedComplexity: { time: "O(n)", space: "O(n)" },
    tests: [
      { input: [[2, 7, 11, 15], 9], expected: [0, 1] },
      { input: [[3, 2, 4], 6], expected: [1, 2] },
      { input: [[3, 3], 6], expected: [0, 1] },
    ],
    compare(actual, expected) {
      if (!Array.isArray(actual) || actual.length !== 2) return false;
      return (
        (actual[0] === expected[0] && actual[1] === expected[1]) ||
        (actual[0] === expected[1] && actual[1] === expected[0])
      );
    },
  },
};

async function executeOnJudge0({ sourceCode, language }) {
  const languageId = languageMap[String(language).toLowerCase()];
  if (!languageId) {
    return {
      ok: false,
      error: "Unsupported language. Use JavaScript, Python, Java, or C++.",
    };
  }

  if (!JUDGE0_API_KEY) {
    return {
      ok: false,
      error:
        "Judge0 API key is missing. Set JUDGE0_API_KEY in backend .env to enable secure execution.",
    };
  }

  try {
    const response = await axios.post(
      JUDGE0_API_URL,
      {
        source_code: sourceCode,
        language_id: languageId,
      },
      {
        headers: {
          "Content-Type": "application/json",
          "x-rapidapi-key": JUDGE0_API_KEY,
          "x-rapidapi-host": JUDGE0_API_HOST,
        },
        timeout: 15000,
      },
    );

    const data = response.data || {};
    const statusId = data.status?.id;
    const hasCompileError = !!data.compile_output;
    const hasRuntimeError = !!data.stderr;

    if (hasCompileError || hasRuntimeError || (statusId && statusId >= 6)) {
      return {
        ok: false,
        error:
          data.compile_output ||
          data.stderr ||
          data.message ||
          "Execution failed",
      };
    }

    return {
      ok: true,
      output: (data.stdout || "").trim(),
      raw: data,
    };
  } catch (e) {
    return {
      ok: false,
      error: e.response?.data?.message || e.message || "Judge0 request failed",
    };
  }
}

function buildTwoSumRunnerSource(userCode, nums, target) {
  return `${userCode}
const __nums = ${JSON.stringify(nums)};
const __target = ${JSON.stringify(target)};
if (typeof twoSum !== "function") {
  throw new Error("Function twoSum(nums, target) not found.");
}
const __res = twoSum(__nums, __target);
console.log(JSON.stringify(__res));`;
}

async function evaluateWithJudge0Tests(code, language, questionId) {
  const suite = codingTestSuites[Number(questionId)];
  if (!suite) return null;

  if (String(language).toLowerCase() !== "javascript") {
    return {
      supported: false,
      reason:
        "Strict auto-check is currently enabled for JavaScript on this problem.",
    };
  }

  for (const tc of suite.tests) {
    const sourceCode = buildTwoSumRunnerSource(code, tc.input[0], tc.input[1]);
    const exec = await executeOnJudge0({ sourceCode, language });

    if (!exec.ok) {
      return {
        supported: true,
        passed: false,
        runtimeError: exec.error,
        expectedComplexity: suite.expectedComplexity,
      };
    }

    let parsed;
    try {
      parsed = JSON.parse(exec.output);
    } catch {
      return {
        supported: true,
        passed: false,
        runtimeError:
          "Output format is invalid. Return array of 2 indices, e.g. [0,1].",
        expectedComplexity: suite.expectedComplexity,
      };
    }

    if (!suite.compare(parsed, tc.expected)) {
      return {
        supported: true,
        passed: false,
        failingCase: tc,
        output: parsed,
        expectedComplexity: suite.expectedComplexity,
      };
    }
  }

  return {
    supported: true,
    passed: true,
    expectedComplexity: suite.expectedComplexity,
  };
}

async function extractTextUsingOCRSpace(buffer, fileName = "resume.pdf") {
  try {
    const form = new FormData();
    form.append("file", buffer, {
      filename: fileName,
      contentType: "application/pdf",
    });
    form.append("language", "eng");
    form.append("isOverlayRequired", "false");
    form.append("OCREngine", "2");
    form.append("scale", "true");

    const response = await axios.post(OCR_SPACE_API_URL, form, {
      headers: {
        ...form.getHeaders(),
        apikey: OCR_SPACE_API_KEY,
      },
      timeout: 30000,
      maxContentLength: Infinity,
      maxBodyLength: Infinity,
    });

    const parsed = response.data?.ParsedResults || [];
    const text = parsed
      .map((p) => p?.ParsedText || "")
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();

    return {
      text,
      ok: text.length > 20,
      rawError:
        response.data?.ErrorMessage || response.data?.ErrorDetails || null,
    };
  } catch (e) {
    return {
      text: "",
      ok: false,
      rawError: e.response?.data || e.message,
    };
  }
}

function safeExtractJson(text) {
  if (!text) return null;

  const cleanedText = String(text)
    .replace(/```json|```/gi, "")
    .trim();
  const jsonMatch = cleanedText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;

  try {
    return JSON.parse(jsonMatch[0]);
  } catch {
    const repaired = jsonMatch[0]
      .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
      .replace(/,\s*([}\]])/g, "$1")
      .replace(/([{,]\s*)(\w+):/g, '$1"$2":');
    return JSON.parse(repaired);
  }
}

function fallbackEvaluation(answer = "") {
  const wordCount = String(answer).trim().split(/\s+/).filter(Boolean).length;
  const score = Math.max(2, Math.min(6, Math.round(wordCount / 20) + 2));

  return {
    score,
    feedback:
      "Your response was received, but the AI evaluator is temporarily unavailable. Keep your answer structured and include key concepts with examples.",
    missing:
      "Add more depth, technical detail, and at least one practical example to improve quality.",
    ideal:
      "A strong answer should define the concept clearly, explain why it matters, and include a concise real-world example.",
  };
}

function buildActionPlanFromArrays(improvements = [], missing = []) {
  const items = [...improvements, ...missing].filter(Boolean).slice(0, 5);
  return items.map((item, idx) => ({
    section: `Resume Section ${idx + 1}`,
    whereToEdit: "Relevant heading and first two bullet points",
    whatToWrite: item,
    example:
      "Built a scalable project using React and Node.js, improved load time by 35%, and documented measurable outcomes.",
  }));
}

function fallbackResumeAnalysis() {
  return {
    score: 62,
    strengths: [
      "The resume includes foundational technical content.",
      "Core sections are present with readable formatting.",
      "Project intent is visible and can be improved further.",
    ],
    improvements: [
      "Add measurable impact to project bullets (numbers, percentages, outcomes).",
      "Strengthen the professional summary with a clear role focus and skills.",
      "Refine technical skills into categorized groups (Languages, Frameworks, Tools).",
    ],
    missing: ["Role-specific achievements", "Strong quantified project impact"],
    verdict:
      "The resume has a good base, but it needs stronger impact-focused writing. Add quantified outcomes and clearer role targeting to improve shortlisting chances.",
    actionPlan: [
      {
        section: "Professional Summary",
        whereToEdit: "Top summary section under name/contact",
        whatToWrite:
          "Write a 2-3 line summary with target role, core stack, and one achievement.",
        example:
          "Entry-level Software Engineer focused on MERN stack, built 3 production-ready projects, and improved API response time by 28% in internship work.",
      },
      {
        section: "Projects",
        whereToEdit: "Each project bullet under project title",
        whatToWrite:
          "Use action + technology + measurable result format for every bullet.",
        example:
          "Implemented JWT-based authentication in a MERN app, reducing unauthorized access incidents to zero during testing.",
      },
      {
        section: "Technical Skills",
        whereToEdit: "Skills section",
        whatToWrite:
          "Group skills by category and remove vague or duplicate entries.",
        example:
          "Languages: JavaScript, Python | Frameworks: React, Express | Tools: Git, Postman, Docker",
      },
    ],
  };
}

function computeAtsScore(resumeText = "") {
  const text = String(resumeText).toLowerCase();

  const sectionChecks = [
    /summary|objective|profile/.test(text),
    /education|b\.?tech|bachelor|cgpa/.test(text),
    /skills|technical skills|tech stack/.test(text),
    /project|projects/.test(text),
    /experience|internship|work experience/.test(text),
    /github|linkedin|email|phone/.test(text),
  ];

  const sectionScore =
    (sectionChecks.filter(Boolean).length / sectionChecks.length) * 45;

  const quantMatches =
    text.match(/\b\d+\s?(%|\+|x|users|ms|sec|days|months|years)\b/g) || [];
  const impactScore = Math.min(20, quantMatches.length * 4);

  const actionVerbs = [
    "built",
    "developed",
    "implemented",
    "optimized",
    "designed",
    "deployed",
    "integrated",
    "automated",
  ];
  const actionCount = actionVerbs.reduce(
    (count, verb) =>
      count + (text.match(new RegExp(`\\b${verb}\\b`, "g")) || []).length,
    0,
  );
  const writingScore = Math.min(15, actionCount * 2);

  const keywordBuckets = [
    ["javascript", "typescript", "python", "java", "c++"],
    ["react", "node", "express", "next", "spring"],
    ["sql", "mongodb", "postgres", "mysql", "redis"],
    ["aws", "docker", "git", "postman", "linux"],
  ];
  const keywordCoverage = keywordBuckets.filter((bucket) =>
    bucket.some((k) => text.includes(k)),
  ).length;
  const skillsScore = (keywordCoverage / keywordBuckets.length) * 20;

  return Math.round(sectionScore + impactScore + writingScore + skillsScore);
}

const app = express();
app.use(
  cors({
    origin: process.env.FRONTEND_ORIGIN || true,
    credentials: true,
  }),
);
app.use(helmet());
app.use(express.json());

const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { error: "Too many auth attempts. Try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});

const aiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 80,
  message: { error: "Too many AI requests. Try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});

app.use(globalLimiter);
app.use("/evaluate", aiLimiter);
app.use("/analyze-resume", aiLimiter);
app.use("/evaluate-solution", aiLimiter);

app.get("/", (req, res) => {
  res.json({
    status: "PlacePrep backend live!",
    version: "1.0.0",
    timestamp: new Date().toISOString(),
    groqEnabled: !!process.env.GROQ_API_KEY,
    environment: process.env.NODE_ENV || "production",
  });
});

const registerSchema = z.object({
  name: z.string().trim().min(2, "Name is required"),
  email: z.string().trim().email("Valid email is required"),
  password: z.string().min(6, "Password must be at least 6 characters"),
  college: z.string().trim().min(2, "College is required"),
});

const loginSchema = z.object({
  email: z.string().trim().email("Valid email is required"),
  password: z.string().min(1, "Password is required"),
});

const evaluateSchema = z.object({
  question: z.string().trim().min(1, "Question is required"),
  answer: z.string().trim().min(1, "Answer is required"),
});

const analyzeResumeSchema = z.object({
  resumeText: z.string().optional().default(""),
});

const runCodeSchema = z.object({
  code: z.string().trim().min(1, "Code is required"),
  language: z.string().trim().min(1, "Language is required"),
  questionId: z.number().int().positive().optional(),
});

const evaluateSolutionSchema = z.object({
  code: z.string().trim().min(1, "Code is required"),
  language: z.string().trim().min(1, "Language is required"),
  questionId: z.number().int().positive().optional(),
  title: z.string().trim().min(1, "Title is required"),
});

app.post("/auth/register", authLimiter, async (req, res) => {
  const body = validateBody(registerSchema, req, res);
  if (!body) return;

  const email = body.email.trim().toLowerCase();
  const users = readUsers();
  if (users.some((u) => u.email === email)) {
    return res.status(409).json({ error: "This email is already registered" });
  }

  const passwordHash = await bcrypt.hash(body.password, 10);
  const user = {
    id: Date.now(),
    name: body.name.trim(),
    email,
    college: body.college.trim(),
    passwordHash,
    createdAt: new Date().toISOString(),
  };

  users.push(user);
  writeUsers(users);

  const token = createToken(user);
  return res.status(201).json({
    token,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      college: user.college,
    },
  });
});

app.post("/auth/login", authLimiter, async (req, res) => {
  const body = validateBody(loginSchema, req, res);
  if (!body) return;

  const email = body.email.trim().toLowerCase();
  const users = readUsers();
  const user = users.find((u) => u.email === email);
  if (!user) {
    return res.status(401).json({ error: "Invalid email or password" });
  }

  const isValid = await bcrypt.compare(body.password, user.passwordHash || "");
  if (!isValid) {
    return res.status(401).json({ error: "Invalid email or password" });
  }

  const token = createToken(user);
  return res.json({
    token,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      college: user.college,
    },
  });
});

app.get("/auth/me", authMiddleware, (req, res) => {
  return res.json({ user: req.user });
});

app.post("/evaluate", async (req, res) => {
  const body = validateBody(evaluateSchema, req, res);
  if (!body) return;
  const { question, answer } = body;

  const prompt = `You are an experienced technical interviewer evaluating answers for a technical interview. Your job is to give FAIR and LENIENT scores, especially for well-structured, detailed answers.

Question: "${question}"
Candidate Answer: "${answer}"

SCORING GUIDELINES:
- 9-10: Excellent, detailed, comprehensive answer with examples
- 8-9: Very good, includes most key points with some depth
- 7-8: Good, covers main concepts clearly
- 6-7: Decent, covers basics with some gaps
- 5-6: Average, missing some key details
- 4-5: Below average, incomplete understanding
- 2-4: Poor, major gaps in understanding
- 0-2: No meaningful content

IMPORTANT RULES:
- Respond only in professional English.
- Do not use Hindi or Hinglish.
- Return ONLY valid JSON.
- Give HIGHER scores (8-10 range) for well-written, structured answers with examples and real-world context.
- Be generous for quality answers - if the candidate clearly understands the topic and explains it well, score should be 8+.

Return JSON in this exact shape:
{
  "score": <number between 0 and 10>,
  "feedback": "<2-3 lines praising what was good and noting gaps in professional English>",
  "missing": "<key missing points in 1 concise line, or 'Great answer!' if nothing major missing>",
  "ideal": "<ideal answer in 1-2 concise lines>"
}`;

  try {
    if (!process.env.GROQ_API_KEY) {
      console.warn("GROQ_API_KEY is missing. Returning fallback evaluation.");
      return res.json(fallbackEvaluation(answer));
    }

    const response = await axios.post(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        model: "llama-3.1-8b-instant",
        messages: [{ role: "user", content: prompt }],
        response_format: { type: "json_object" },
        temperature: 0,
        max_tokens: 400,
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
          "Content-Type": "application/json",
        },
      },
    );

    const text = response.data.choices?.[0]?.message?.content || "";
    console.log("Groq response:", text);

    const parsed = safeExtractJson(text);
    if (!parsed) return res.json(fallbackEvaluation(answer));

    return res.json(parsed);
  } catch (e) {
    console.error(e.response?.data || e.message);
    return res.json(fallbackEvaluation(answer));
  }
});

app.post("/upload-resume", upload.single("pdf"), async (req, res) => {
  try {
    if (!req.file) throw new Error("No file uploaded");

    const items = [];
    await new Promise((resolve, reject) => {
      new PdfReader().parseBuffer(req.file.buffer, (err, item) => {
        if (err) reject(err);
        else if (!item) resolve();
        else if (item.text) items.push(item.text);
      });
    });

    let text = items.join(" ").replace(/\s+/g, " ").trim();
    let extractionMode = "pdf-text";
    let warning = null;

    // Fallback OCR for scanned/image-based PDFs
    if (text.length < 40) {
      const ocr = await extractTextUsingOCRSpace(
        req.file.buffer,
        req.file.originalname || "resume.pdf",
      );

      if (ocr.ok) {
        text = ocr.text;
        extractionMode = "ocr-fallback";
      } else {
        warning =
          "Text extraction is low for this PDF. OCR fallback also returned limited text. For best result, upload an export PDF from Word/Docs.";
      }
    }

    res.json({
      text,
      extractionMode,
      extractedChars: text.length,
      warning,
    });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: "PDF parse failed" });
  }
});

app.post("/analyze-resume", async (req, res) => {
  const body = validateBody(analyzeResumeSchema, req, res);
  if (!body) return;
  const resumeText = body.resumeText || "";

  const normalizedResume = (resumeText || "").replace(/\s+/g, " ").trim();
  const atsScore = computeAtsScore(normalizedResume);

  if (!normalizedResume) {
    const fallback = fallbackResumeAnalysis();
    fallback.score = 35;
    fallback.verdict =
      "We could not extract readable text from your PDF. This usually happens with scanned/image-based resumes. Please upload a text-based PDF for accurate ATS analysis.";
    fallback.improvements = [
      "Export resume directly from Word/Docs as PDF (not scanned image).",
      "Ensure selectable text exists in the PDF.",
      "Re-upload the updated PDF for accurate AI scoring.",
    ];
    fallback.missing = [
      "Readable resume text",
      "Extractable sections for ATS parsing",
    ];
    fallback.actionPlan = [
      {
        section: "File Format",
        whereToEdit: "Resume export settings",
        whatToWrite:
          "Use a text-based PDF export so ATS tools can parse content.",
        example:
          "Save As → PDF (Standard) from Word/Google Docs; avoid scanned/photo PDFs.",
      },
      {
        section: "Re-upload",
        whereToEdit: "Resume Analyzer upload",
        whatToWrite:
          "Upload the newly exported text-based PDF for fresh analysis.",
        example: "Re-upload updated resume and verify score/feedback appears.",
      },
    ];
    return res.json(fallback);
  }

  if (resumeAnalysisCache.has(normalizedResume)) {
    return res.json(resumeAnalysisCache.get(normalizedResume));
  }

  const prompt = `You are an expert resume reviewer for entry-level candidates.

Resume text:
"${normalizedResume}"

Use a strict and deterministic rubric:
- Contact details and professionalism: 15
- Education clarity: 15
- Skills relevance and clarity: 15
- Project depth and impact: 25
- Experience/Internship quality: 20
- Structure, grammar, ATS readability: 10

IMPORTANT RULES:
- Respond only in professional English.
- Do not use Hindi or Hinglish.
- Return only valid JSON.

Return ONLY valid JSON in this exact shape:
{
  "score": <integer between 0 and 100>,
  "strengths": ["<strength 1>", "<strength 2>", "<strength 3>"],
  "improvements": ["<improvement 1>", "<improvement 2>", "<improvement 3>"],
  "missing": ["<missing section 1>", "<missing section 2>"],
  "verdict": "<2-3 lines in professional English>",
  "actionPlan": [
    {
      "section": "<section name>",
      "whereToEdit": "<exact location in resume where user should edit>",
      "whatToWrite": "<exact guidance on what user should write>",
      "example": "<ready-to-use sample line user can adapt>"
    }
  ]
}`;

  try {
    if (!process.env.GROQ_API_KEY) {
      const fallback = fallbackResumeAnalysis();
      fallback.score = atsScore;
      resumeAnalysisCache.set(normalizedResume, fallback);
      return res.json(fallback);
    }

    const response = await axios.post(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        model: "llama-3.1-8b-instant",
        messages: [{ role: "user", content: prompt }],
        response_format: { type: "json_object" },
        temperature: 0,
        max_tokens: 600,
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
          "Content-Type": "application/json",
        },
      },
    );

    const text = response.data.choices?.[0]?.message?.content || "";
    console.log("Resume analysis:", text);

    const parsed = safeExtractJson(text);
    if (!parsed) {
      const fallback = fallbackResumeAnalysis();
      fallback.score = atsScore;
      resumeAnalysisCache.set(normalizedResume, fallback);
      return res.json(fallback);
    }

    parsed.score = atsScore;

    parsed.actionPlan =
      parsed.actionPlan?.length > 0
        ? parsed.actionPlan
        : buildActionPlanFromArrays(parsed.improvements, parsed.missing);

    resumeAnalysisCache.set(normalizedResume, parsed);
    return res.json(parsed);
  } catch (e) {
    console.error(e.response?.data || e.message);
    const fallback = fallbackResumeAnalysis();
    fallback.score = atsScore;
    resumeAnalysisCache.set(normalizedResume, fallback);
    return res.json(fallback);
  }
});

// Run code endpoint
app.post("/run-code", async (req, res) => {
  const body = validateBody(runCodeSchema, req, res);
  if (!body) return;
  const { code, language, questionId } = body;

  try {
    const checked = await evaluateWithJudge0Tests(code, language, questionId);

    if (!checked) {
      const exec = await executeOnJudge0({ sourceCode: code, language });
      if (!exec.ok) return res.json({ output: null, error: exec.error });
      return res.json({
        output: exec.output || "Code executed successfully.",
        error: null,
      });
    }

    if (!checked.supported) {
      return res.json({ output: null, error: checked.reason });
    }

    if (checked.runtimeError) {
      return res.json({
        output: null,
        error: `Runtime error: ${checked.runtimeError}`,
      });
    }

    if (checked.passed) {
      return res.json({ output: "Run passed on sample tests.", error: null });
    }

    return res.json({
      output: null,
      error: `Run failed. Input: ${JSON.stringify(checked.failingCase.input)} | Expected: ${JSON.stringify(checked.failingCase.expected)} | Got: ${JSON.stringify(checked.output)}`,
    });
  } catch (e) {
    res.json({ output: null, error: "Execution failed: " + e.message });
  }
});

// Evaluate solution endpoint
app.post("/evaluate-solution", async (req, res) => {
  const body = validateBody(evaluateSolutionSchema, req, res);
  if (!body) return;
  const { code, language, questionId, title } = body;

  const builtIn = await evaluateWithJudge0Tests(code, language, questionId);
  if (builtIn && builtIn.supported) {
    if (builtIn.runtimeError) {
      return res.json({
        passed: false,
        score: 15,
        feedback: "Code has runtime/syntax issues.",
        errors: builtIn.runtimeError,
        timeComplexity: builtIn.expectedComplexity.time,
        spaceComplexity: builtIn.expectedComplexity.space,
        improvements:
          "Fix runtime/syntax error, ensure correct function name, and return expected output format.",
        bestApproach: "Use hash map based one-pass lookup for this problem.",
      });
    }

    if (!builtIn.passed) {
      return res.json({
        passed: false,
        score: 35,
        feedback: "Logic is not correct for all required test cases.",
        errors: `Failed case -> Input: ${JSON.stringify(builtIn.failingCase.input)}, Expected: ${JSON.stringify(builtIn.failingCase.expected)}, Got: ${JSON.stringify(builtIn.output)}`,
        timeComplexity: builtIn.expectedComplexity.time,
        spaceComplexity: builtIn.expectedComplexity.space,
        improvements:
          "Fix lookup/index handling and ensure the function returns exactly two valid indices.",
        bestApproach:
          "Use hash map to store previous values and check complement in O(n).",
      });
    }

    return res.json({
      passed: true,
      score: 92,
      feedback:
        "Correct solution. Your code passes built-in tests for this problem and follows expected approach.",
      errors: "",
      timeComplexity: builtIn.expectedComplexity.time,
      spaceComplexity: builtIn.expectedComplexity.space,
      improvements:
        "Code is valid. You can add minor readability improvements.",
      bestApproach: "One-pass hash map approach is optimal for this problem.",
    });
  }

  if (builtIn && !builtIn.supported) {
    return res.json({
      passed: false,
      score: 0,
      feedback: builtIn.reason,
      errors: builtIn.reason,
      timeComplexity: "Unknown",
      spaceComplexity: "Unknown",
      improvements:
        "Switch to JavaScript for strict auto-check on supported problems.",
      bestApproach:
        "Use language supported by auto-check or submit for AI review.",
    });
  }

  const prompt = `You are a senior competitive programmer and technical interviewer evaluating a coding solution.

Question: "${title}"
Language: ${language}
User's Code:
\`\`\`
${code}
\`\`\`

IMPORTANT: Evaluate based on typical LeetCode constraints. Do NOT fail just because null/undefined checks are missing unless problem statement requires them. Check for:
1. Does the code solve the problem correctly?
2. Does it handle edge cases relevant to given constraints?
3. Are there any off-by-one errors?
4. Any infinite loops or logic errors?
5. Does it match expected output format?

SCORING RULES (STRICT):
- 0-20: Code doesn't compile or run at all
- 21-40: Wrong logic, fails most test cases, incorrect approach
- 41-60: Partially correct but fails edge cases or has bugs
- 61-80: Mostly correct but may have minor issues
- 81-100: Correct solution, handles edge cases, optimal or near-optimal

Respond only in professional English. Return ONLY valid JSON. Be strict on correctness but constraint-aware.

{
  "passed": <boolean - true only when solution matches problem constraints and expected outputs>,
  "score": <0-100 - be STRICT>,
  "feedback": "<Specific evaluation: what works, what's broken, exact errors>",
  "errors": "<If failed: list specific test cases that would fail, e.g., input [1,2], null array, etc.>",
  "timeComplexity": "<O(?) notation - from their code>",
  "spaceComplexity": "<O(?) notation - from their code>",
  "improvements": "<Specific things to fix, not generic>",
  "bestApproach": "<Optimal approach and why their approach is suboptimal if true>"
}`;

  try {
    if (!process.env.GROQ_API_KEY) {
      return res.json({
        passed: false,
        score: 45,
        feedback:
          "Code has basic structure but needs verification for correctness and edge cases.",
        errors:
          "Unable to verify - test with various cases including empty input, single elements, and boundary conditions.",
        timeComplexity: "Unknown",
        spaceComplexity: "Unknown",
        improvements:
          "Add edge case handling and verify against all test scenarios.",
        bestApproach:
          "Compare your approach with optimal solutions after fixing bugs.",
      });
    }

    const response = await axios.post(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        model: "llama-3.1-8b-instant",
        messages: [{ role: "user", content: prompt }],
        response_format: { type: "json_object" },
        temperature: 0,
        max_tokens: 600,
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
          "Content-Type": "application/json",
        },
      },
    );

    const text = response.data.choices?.[0]?.message?.content || "";
    const parsed = safeExtractJson(text);

    if (!parsed) {
      return res.json({
        passed: false,
        score: 50,
        feedback:
          "Code structure exists but correctness cannot be verified. Thoroughly test edge cases.",
        errors:
          "Test with: empty inputs, single elements, null values, negative numbers, large inputs.",
        timeComplexity: "Unknown",
        spaceComplexity: "Unknown",
        improvements: "Add comprehensive error handling and test cases.",
        bestApproach:
          "Review problem constraints and expected outputs carefully.",
      });
    }

    return res.json(parsed);
  } catch (e) {
    console.error(e.response?.data || e.message);
    return res.json({
      passed: false,
      score: 35,
      feedback:
        "Unable to fully evaluate. Your code may have syntax errors or logic issues.",
      errors:
        "Code failed evaluation checks. Verify: syntax correctness, variable initialization, loop termination, return types.",
      timeComplexity: "Unknown",
      spaceComplexity: "Unknown",
      improvements: "Debug and test your code thoroughly.",
      bestApproach: "Start with a brute force approach, then optimize.",
    });
  }
});

app.listen(3001, () => console.log("✓ Backend running on port 3001"));
