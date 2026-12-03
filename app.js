// ==========================================
// 1. SUPABASE CONFIGURATION
// ==========================================
const SUPABASE_URL = "https://ouwzoxqhrxzgcuvcyesv.supabase.co";
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im91d3pveHFocnh6Z2N1dmN5ZXN2Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU5NzcyNzIsImV4cCI6MjExMTU1MzI3Mn0.PGJigRp5C-3dNTXazChA8F-dqRE5m4U9nh3_rTOTg_E";

const db = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

const params = new URLSearchParams(window.location.search);
const mode = params.get("mode");      // 'tv' | 'admin' | null (student)
const tvKeyParam = params.get("key"); // Secret key for Smart Board
const quizParam = params.get("quiz"); // Direct quiz ID from QR scan

let appSettings = JSON.parse(localStorage.getItem("ftc_settings") || "null");
let allQuizzes = JSON.parse(localStorage.getItem("ftc_quizzes") || "[]");
let activeQuizId = null;
let submissions = [];

// Generate or retrieve persistent Device ID for 1-attempt enforcement
function getDeviceId() {
  let id = localStorage.getItem("ftc_device_id");
  if (!id) {
    id = "dev_" + Math.random().toString(36).substring(2, 12) + "_" + Date.now();
    localStorage.setItem("ftc_device_id", id);
  }
  return id;
}

// Fetch student's public IPv4 address silently for backend logging
async function getPublicIp() {
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 3000);
    const res = await fetch("https://api.ipify.org?format=json", { signal: controller.signal });
    const data = await res.json();
    return data.ip || "Unknown";
  } catch (e) {
    return "Unknown";
  }
}

// ==========================================
// 2. INITIALIZATION
// ==========================================
async function init() {
  if (appSettings && allQuizzes.length > 0 && mode !== "admin") {
    const liveCached = allQuizzes.filter(q => q.is_active);
    activeQuizId = quizParam || (liveCached[0] ? liveCached[0].id : null);
    routeApp();
  }

  try {
    const [settingsRes, quizzesRes] = await Promise.all([
      db.from("settings").select("*").eq("id", 1).single(),
      db.from("quizzes").select("*").order("created_at", { ascending: false })
    ]);

    if (settingsRes.error) throw settingsRes.error;
    if (quizzesRes.error) throw quizzesRes.error;

    const firstRender = !appSettings || allQuizzes.length === 0 || mode === "admin";
    appSettings = settingsRes.data;
    allQuizzes = quizzesRes.data || [];

    localStorage.setItem("ftc_settings", JSON.stringify(appSettings));
    localStorage.setItem("ftc_quizzes", JSON.stringify(allQuizzes));

    const liveQuizzes = allQuizzes.filter(q => q.is_active);
    activeQuizId = quizParam || (liveQuizzes[0] ? liveQuizzes[0].id : null);

    if (firstRender) {
      routeApp();
    }
  } catch (err) {
    if (!appSettings) {
      document.getElementById("app").innerHTML = `
        <div class="container" style="margin-top:60px;">
          <div class="card" style="border-color: var(--danger);">
            <h3 style="color: var(--danger); margin-bottom:8px;">Database Connection Error</h3>
            <p class="muted">${err.message}</p>
          </div>
        </div>`;
    }
  }
}

function routeApp() {
  if (mode === "admin") {
    renderAdminLogin();
  } else if (mode === "tv") {
    verifyAndRenderSmartBoard();
  } else {
    renderStudentPortal();
  }
}

// ==========================================
// 3. STUDENT VIEW (SHUFFLED OPTIONS, 1-ATTEMPT LOCK, ANTI-CHEAT)
// ==========================================
let studentAnswers = {};
let shuffledOrderMap = {};
let testStartTime = 0;
let currentSubmissionId = null;
let activeStudentQuiz = null;
let tabSwitchCount = 0;
let antiCheatAttached = false;
let currentStudentIp = "Unknown";

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function renderStudentPortal() {
  const app = document.getElementById("app");
  const liveQuizzes = allQuizzes.filter(q => q.is_active);

  if (quizParam) {
    const targetQuiz = liveQuizzes.find(q => q.id === quizParam);
    if (!targetQuiz) {
      app.innerHTML = `
        <div class="container">
          <div class="brand-header">
            <span class="brand-badge">FUTURE TRACK COACHING</span>
            <h1>Live Quizzes</h1>
          </div>
          <div class="card" style="text-align:center;">
            <p>This quiz is currently closed or not active.</p>
          </div>
        </div>`;
      return;
    }
    checkAttemptAndEnter(targetQuiz);
    return;
  }

  app.innerHTML = `
    <div class="container">
      <div class="brand-header">
        <span class="brand-badge"><span class="live-dot"></span>FUTURE TRACK COACHING</span>
        <h1>Live Quizzes</h1>
        <p class="muted">Select an active test below or scan the Smart Board QR code</p>
      </div>
      ${liveQuizzes.length === 0
        ? `<div class="card" style="text-align:center;"><p class="muted">No live quiz active right now. Wait for Sir to start the test.</p></div>`
        : liveQuizzes.map(q => `
            <div class="card quiz-item">
              <div>
                <h3>${escapeHtml(q.title)}</h3>
                <p class="muted">${q.questions.length} Questions</p>
              </div>
              <button class="btn" onclick="startQuizById('${q.id}')">Join</button>
            </div>
          `).join("")
      }
    </div>`;
}

function startQuizById(id) {
  const quiz = allQuizzes.find(q => q.id === id);
  if (quiz) checkAttemptAndEnter(quiz);
}

async function checkAttemptAndEnter(quiz) {
  const deviceId = getDeviceId();
  const localSession = JSON.parse(localStorage.getItem("ftc_session_" + quiz.id) || "null");

  if (localSession && localSession.finished) {
    renderAttemptBlockedScreen(quiz, localSession.studentName, localSession.finalScore, localSession.timeTaken);
    return;
  }

  if (localSession && localSession.submissionId && !localSession.finished) {
    const { data: existingRow } = await db
      .from("submissions")
      .select("*")
      .eq("id", localSession.submissionId)
      .maybeSingle();

    if (existingRow) {
      if (existingRow.status === "finished") {
        localSession.finished = true;
        localSession.finalScore = existingRow.score;
        localSession.timeTaken = existingRow.time_taken;
        localStorage.setItem("ftc_session_" + quiz.id, JSON.stringify(localSession));
        renderAttemptBlockedScreen(quiz, existingRow.student_name, existingRow.score, existingRow.time_taken);
        return;
      }

      activeStudentQuiz = quiz;
      studentAnswers = localSession.answers || {};
      shuffledOrderMap = localSession.shuffledOrderMap || buildShuffledMap(quiz);
      testStartTime = localSession.startTime || Date.now();
      currentSubmissionId = existingRow.id;
      tabSwitchCount = existingRow.tab_switches || 0;
      currentStudentIp = existingRow.student_ip || "Unknown";
      window.currentStudentName = existingRow.student_name;
      renderActiveQuestionsScreen();
      return;
    } else {
      localStorage.removeItem("ftc_session_" + quiz.id);
    }
  }

  const { data: prevDeviceAttempt } = await db
    .from("submissions")
    .select("*")
    .eq("quiz_id", quiz.id)
    .eq("device_id", deviceId)
    .maybeSingle();

  if (prevDeviceAttempt) {
    renderAttemptBlockedScreen(quiz, prevDeviceAttempt.student_name, prevDeviceAttempt.score, prevDeviceAttempt.time_taken);
    return;
  }

  renderStudentNameEntry(quiz);
}

function renderAttemptBlockedScreen(quiz, studentName, score, timeTaken) {
  document.getElementById("app").innerHTML = `
    <div class="container" style="margin-top: 40px;">
      <div class="card" style="text-align:center; border-color: var(--danger); padding: 36px 20px;">
        <span class="brand-badge" style="color: var(--danger); border-color: var(--danger);">SECOND ATTEMPT BLOCKED</span>
        <h2 style="margin: 10px 0;">Attempt Already Recorded</h2>
        <p class="muted" style="margin-bottom: 14px;">Only <strong>1 attempt per student/device</strong> is allowed for <strong>${escapeHtml(quiz.title)}</strong>.</p>
        <div class="review-item" style="text-align:left; max-width: 360px; margin: 0 auto;">
          <div>Student: <strong>${escapeHtml(studentName || "Recorded")}</strong></div>
          ${score !== undefined ? `<div>Recorded Score: <strong style="color:var(--success);">${score} / ${quiz.questions.length}</strong></div>` : ""}
          ${timeTaken ? `<div>Time Taken: <strong>${formatTime(timeTaken)}</strong></div>` : ""}
        </div>
        <p class="muted" style="margin-top: 16px; font-size: 0.85rem;">If you entered the wrong name by mistake, ask Admin to remove your entry first.</p>
      </div>
    </div>`;
}

function renderStudentNameEntry(quiz) {
  const app = document.getElementById("app");
  app.innerHTML = `
    <div class="container">
      <div class="brand-header">
        <span class="brand-badge"><span class="live-dot"></span>FUTURE TRACK COACHING</span>
        <h1>${escapeHtml(quiz.title)}</h1>
        <p class="muted">${quiz.questions.length} Questions • 1 Attempt Only • Live Anti-Cheat Active</p>
      </div>
      <div class="card">
        <label><strong>Enter Your Full Name</strong></label>
        <input type="text" id="student-name-input" placeholder="e.g. Aarav Sharma" autocomplete="name" />
        <p class="muted" style="font-size: 0.84rem; margin-bottom: 14px;">
          ⚠️ Do not switch tabs, minimize browser, or open AI apps during the quiz—screen exits are reported live to the Smart Board.
        </p>
        <button class="btn btn-full" id="start-btn" onclick="beginStudentTest('${quiz.id}')">Start Quiz Now</button>
      </div>
    </div>`;
}

function buildShuffledMap(quiz) {
  const map = {};
  quiz.questions.forEach((item, qIdx) => {
    const indices = item.options.map((_, i) => i);
    map[qIdx] = shuffleArray(indices);
  });
  return map;
}

async function beginStudentTest(quizId) {
  const nameInput = document.getElementById("student-name-input").value.trim();
  if (!nameInput) return alert("Please enter your name first!");

  const startBtn = document.getElementById("start-btn");
  startBtn.disabled = true;
  startBtn.innerText = "Verifying Device & Joining...";

  const quiz = allQuizzes.find(q => q.id === quizId);
  const deviceId = getDeviceId();
  currentStudentIp = await getPublicIp();

  const { data: existing } = await db
    .from("submissions")
    .select("*")
    .eq("quiz_id", quizId)
    .eq("device_id", deviceId)
    .maybeSingle();

  if (existing) {
    renderAttemptBlockedScreen(quiz, existing.student_name, existing.score, existing.time_taken);
    return;
  }

  activeStudentQuiz = quiz;
  studentAnswers = {};
  shuffledOrderMap = buildShuffledMap(quiz);
  testStartTime = Date.now();
  tabSwitchCount = 0;
  window.currentStudentName = nameInput;

  const initialAnswers = quiz.questions.map(q => ({
    question: q.q,
    options: q.options,
    selected: -1,
    correct: q.answer,
    isCorrect: false
  }));

  const { data, error } = await db
    .from("submissions")
    .insert([{
      quiz_id: quizId,
      student_name: nameInput,
      score: 0,
      total: quiz.questions.length,
      time_taken: 0,
      status: "in_progress",
      answered_count: 0,
      student_ip: currentStudentIp,
      device_id: deviceId,
      tab_switches: 0,
      answers: initialAnswers
    }])
    .select()
    .single();

  if (error) {
    alert("Could not join quiz: " + error.message);
    startBtn.disabled = false;
    startBtn.innerText = "Start Quiz Now";
    return;
  }

  currentSubmissionId = data.id;
  saveSessionToStorage(false);
  renderActiveQuestionsScreen();
}

function saveSessionToStorage(isFinished, finalScore, finalTime) {
  if (!activeStudentQuiz) return;
  localStorage.setItem("ftc_session_" + activeStudentQuiz.id, JSON.stringify({
    submissionId: currentSubmissionId,
    studentName: window.currentStudentName,
    answers: studentAnswers,
    shuffledOrderMap,
    startTime: testStartTime,
    finished: isFinished,
    finalScore,
    timeTaken: finalTime
  }));
}

function attachAntiCheatListeners() {
  if (antiCheatAttached) return;
  antiCheatAttached = true;

  document.addEventListener("copy", e => {
    if (currentSubmissionId) e.preventDefault();
  });
  document.addEventListener("contextmenu", e => {
    if (currentSubmissionId) e.preventDefault();
  });

  document.addEventListener("visibilitychange", async () => {
    if (document.hidden && currentSubmissionId && activeStudentQuiz) {
      tabSwitchCount++;
      await db
        .from("submissions")
        .update({ tab_switches: tabSwitchCount })
        .eq("id", currentSubmissionId);
    } else if (!document.hidden && currentSubmissionId && tabSwitchCount > 0) {
      const banner = document.getElementById("cheat-warning-banner");
      if (banner) {
        banner.style.display = "block";
        banner.innerText = `⚠️ Screen exit detected (${tabSwitchCount}x)! Reported live to Smart Board.`;
      }
    }
  });
}

function renderQuestionMedia(item) {
  let html = "";
  if (Array.isArray(item.table) && item.table.length > 0) {
    html += `<div class="q-table-wrap"><table class="q-data-table">` +
      item.table.map(row =>
        `<tr><th>${escapeHtml(row[0])}</th>` +
        row.slice(1).map(cell => `<td>${escapeHtml(cell)}</td>`).join("") +
        `</tr>`
      ).join("") +
      `</table></div>`;
  }
  if (item.image && typeof item.image === "string" && item.image.trim() !== "") {
    html += `<img src="${escapeHtml(item.image.trim())}" alt="Question Diagram" class="q-diagram-img" loading="lazy" />`;
  }
  return html;
}

function renderActiveQuestionsScreen() {
  attachAntiCheatListeners();
  const quiz = activeStudentQuiz;
  const nameInput = window.currentStudentName;
  const app = document.getElementById("app");

  const watermarkText = Array(18).fill(`${escapeHtml(nameInput)} • FUTURE TRACK COACHING`).join("   ");

  app.innerHTML = `
    <div class="watermark-overlay">${watermarkText}</div>
    <div class="container no-copy">
      <div class="brand-header">
        <span class="brand-badge"><span class="live-dot"></span>LIVE ON SMART BOARD</span>
        <h1>${escapeHtml(quiz.title)}</h1>
        <p class="muted">Student: <strong>${escapeHtml(nameInput)}</strong> • Options Shuffled</p>
      </div>
      <div id="cheat-warning-banner" class="card" style="display:${tabSwitchCount > 0 ? "block" : "none"}; border-color: var(--danger); color: #fca5a5; text-align:center; font-weight:700;">
        ⚠️ Screen exit detected (${tabSwitchCount}x)! Reported live to Smart Board.
      </div>
      <div id="questions-container">
        ${quiz.questions.map((item, qIdx) => {
          const order = shuffledOrderMap[qIdx] || item.options.map((_, i) => i);
          return `
            <div class="card question-block">
              <div class="question-title">Q${qIdx + 1}. ${escapeHtml(item.q).replace(/\n/g, "<br/>")}</div>
              ${renderQuestionMedia(item)}
              ${order.map((origOptIdx, displayPos) => `
                <button class="option-btn ${studentAnswers[qIdx] === origOptIdx ? "selected" : ""}"
                        id="opt-${qIdx}-${origOptIdx}"
                        onclick="selectOption(${qIdx}, ${origOptIdx})">
                  <strong>${String.fromCharCode(65 + displayPos)}.</strong> ${escapeHtml(item.options[origOptIdx])}
                </button>
              `).join("")}
            </div>`;
        }).join("")}
      </div>
      <button class="btn btn-success btn-full" id="submit-quiz-btn" onclick="submitStudentTest()">
        Finish &amp; Lock Final Score
      </button>
    </div>`;
}

function buildCurrentProgress() {
  let score = 0;
  let answeredCount = 0;
  const detailedAnswers = activeStudentQuiz.questions.map((q, idx) => {
    const selected = studentAnswers[idx] !== undefined ? studentAnswers[idx] : -1;
    const isCorrect = selected === q.answer;
    if (selected >= 0) answeredCount++;
    if (isCorrect) score++;
    return {
      question: q.q,
      options: q.options,
      selected,
      correct: q.answer,
      isCorrect
    };
  });
  const timeTaken = Math.max(1, Math.round((Date.now() - testStartTime) / 1000));
  return { score, answeredCount, timeTaken, detailedAnswers };
}

async function selectOption(qIdx, origOptIdx) {
  studentAnswers[qIdx] = origOptIdx;
  saveSessionToStorage(false);

  const totalOpts = activeStudentQuiz.questions[qIdx].options.length;
  for (let i = 0; i < totalOpts; i++) {
    const el = document.getElementById(`opt-${qIdx}-${i}`);
    if (el) el.classList.remove("selected");
  }
  const activeEl = document.getElementById(`opt-${qIdx}-${origOptIdx}`);
  if (activeEl) activeEl.classList.add("selected");

  if (currentSubmissionId && activeStudentQuiz) {
    const { score, answeredCount, timeTaken, detailedAnswers } = buildCurrentProgress();
    await db
      .from("submissions")
      .update({
        score,
        answered_count: answeredCount,
        time_taken: timeTaken,
        answers: detailedAnswers
      })
      .eq("id", currentSubmissionId);
  }
}

async function submitStudentTest() {
  const studentName = window.currentStudentName || "Student";
  const { score, answeredCount, timeTaken, detailedAnswers } = buildCurrentProgress();

  const btn = document.getElementById("submit-quiz-btn");
  btn.disabled = true;
  btn.innerText = "Finalizing Result on Smart Board...";

  const { error } = await db
    .from("submissions")
    .update({
      score,
      answered_count: answeredCount,
      time_taken: timeTaken,
      status: "finished",
      answers: detailedAnswers
    })
    .eq("id", currentSubmissionId);

  if (error) {
    alert("Submission failed. Please check your internet and tap Finish again.");
    btn.disabled = false;
    btn.innerText = "Finish & Lock Final Score";
    return;
  }

  saveSessionToStorage(true, score, timeTaken);
  currentSubmissionId = null;

  document.getElementById("app").innerHTML = `
    <div class="container">
      <div class="card" style="text-align:center; padding: 42px 20px;">
        <span class="brand-badge">FINAL RESULT LOCKED</span>
        <h1 style="margin: 12px 0;">Well Done, ${escapeHtml(studentName)}!</h1>
        <p style="font-size: 1.4rem; margin-bottom: 8px; color: var(--success);">
          Score: <strong>${score} / ${activeStudentQuiz.questions.length}</strong>
        </p>
        <p class="muted">Total Time Taken: <strong>${formatTime(timeTaken)}</strong></p>
        <p class="muted" style="margin-top: 22px;">Look at the Classroom Smart Board for live rankings and full review!</p>
      </div>
    </div>`;
}

// ==========================================
// 4. PRIVATE SMART BOARD / TV VIEW
// ==========================================
}'></textarea>
        <button class="btn btn-success btn-full" onclick="importQuizFromJson()">Import &amp; Publish JSON Quiz</button>
      </div>

      <!-- Create New Quiz Manually -->
      <div class="card">
        <h3>Or Build Quiz Question-by-Question</h3>
        <input type="text" id="new-quiz-title" placeholder="Quiz Title (e.g. Class 12 Macroeconomics - National Income)" />
        <div id="admin-questions-builder"></div>
        <div style="display:flex; gap:10px; margin-top: 10px; flex-wrap:wrap;">
          <button class="btn btn-outline" onclick="addQuestionField()">+ Add Another Question</button>
          <button class="btn btn-success" onclick="saveNewQuiz()">Save &amp; Publish Quiz</button>
        </div>
      </div>

      <!-- Change Admin Password -->
      <div class="card">
        <h3>Change Admin Password</h3>
        <p class="muted" style="margin: 6px 0 10px;">Update the password stored in Supabase for this Admin panel.</p>
        <div style="display:flex; gap:10px; flex-wrap:wrap;">
          <input type="password" id="new-admin-pass" placeholder="Enter new Admin password" style="margin:0; flex:1;" />
          <button class="btn btn-outline" onclick="updateAdminPassword()">Update Password</button>
        </div>
      </div>
    </div>`;

  builderCount = 0;
  addQuestionField();
}

async function updateAdminPassword() {
  const newPass = document.getElementById("new-admin-pass").value.trim();
  if (newPass.length < 4) return alert("Password must be at least 4 characters!");
  const { error } = await db.from("settings").update({ admin_pin: newPass }).eq("id", 1);
  if (error) return alert("Error updating password: " + error.message);
  appSettings.admin_pin = newPass;
  localStorage.setItem("ftc_settings", JSON.stringify(appSettings));
  document.getElementById("new-admin-pass").value = "";
  alert("Admin password updated!");
}

  document.getElementById("qr-modal").classList.add("hidden");
}

function copyAdminQuizLink() {
  const input = document.getElementById("admin-qr-link");
  input.select();
  navigator.clipboard.writeText(input.value);
  alert("Student QR link copied!");
}

// ==========================================
// 8. HELPERS
// ==========================================
function formatTime(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

init();