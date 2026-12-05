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
        <p class="muted">${quiz.questions.length} Questions • 1 Attempt Only • 3-Strike Anti-Cheat Active</p>
      </div>
      <div class="card">
        <label><strong>Enter Your Full Name</strong></label>
        <input type="text" id="student-name-input" placeholder="e.g. Aarav Sharma" autocomplete="name" />
        <p class="muted" style="font-size: 0.84rem; margin-bottom: 14px;">
          ⚠️ Do not switch tabs, minimize browser, use split-screen, or open AI apps (Gemini/ChatGPT). On the <strong>3rd screen exit</strong>, your quiz will automatically close and lock.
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

let lastCheatTimestamp = 0;

function closeAntiCheatOverlay() {
  const overlay = document.getElementById("anticheat-alert-modal");
  if (overlay) overlay.classList.add("hidden");
}

async function handleCheatViolation() {
  if (!currentSubmissionId || !activeStudentQuiz) return;
  if (Date.now() - lastCheatTimestamp < 1500) return;
  lastCheatTimestamp = Date.now();

  tabSwitchCount++;

  await db
    .from("submissions")
    .update({ tab_switches: tabSwitchCount })
    .eq("id", currentSubmissionId);

  const banner = document.getElementById("cheat-warning-banner");
  if (banner) {
    banner.style.display = "block";
    banner.innerText = `⚠️ Screen exit warning (${tabSwitchCount}/3)! Reported live to Smart Board.`;
  }

  if (tabSwitchCount >= 3) {
    closeAntiCheatOverlay();
    await submitStudentTest(true);
    return;
  }

  const overlay = document.getElementById("anticheat-alert-modal");
  const msg = document.getElementById("anticheat-alert-msg");
  if (overlay && msg) {
    msg.innerHTML = `You left the quiz screen or opened another app/AI overlay.<br/><strong>Warning ${tabSwitchCount} of 3</strong> — On the 3rd exit, your quiz will automatically close and lock on the Smart Board.`;
    overlay.classList.remove("hidden");
  }
}

function attachAntiCheatListeners() {
  if (antiCheatAttached) return;
  antiCheatAttached = true;

  ["contextmenu", "copy", "cut", "paste", "dragstart"].forEach(evt => {
    document.addEventListener(evt, e => {
      if (currentSubmissionId && e.target.id !== "student-name-input") {
        e.preventDefault();
      }
    });
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) handleCheatViolation();
  });

  window.addEventListener("blur", () => {
    if (!document.hidden) handleCheatViolation();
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
        ⚠️ Screen exit warning (${tabSwitchCount}/3)! Reported live to Smart Board.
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
      <button class="btn btn-success btn-full" id="submit-quiz-btn" onclick="submitStudentTest(false)">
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

async function submitStudentTest(autoLockedByCheat = false) {
  if (!currentSubmissionId || !activeStudentQuiz) return;
  const studentName = window.currentStudentName || "Student";
  const { score, answeredCount, timeTaken, detailedAnswers } = buildCurrentProgress();
  const subIdToLock = currentSubmissionId;
  currentSubmissionId = null;

  const btn = document.getElementById("submit-quiz-btn");
  if (btn) {
    btn.disabled = true;
    btn.innerText = "Finalizing Result on Smart Board...";
  }

  const { error } = await db
    .from("submissions")
    .update({
      score,
      answered_count: answeredCount,
      time_taken: timeTaken,
      status: "finished",
      tab_switches: tabSwitchCount,
      answers: detailedAnswers
    })
    .eq("id", subIdToLock);

  if (error && !autoLockedByCheat) {
    currentSubmissionId = subIdToLock;
    alert("Submission failed. Please check your internet and tap Finish again.");
    if (btn) {
      btn.disabled = false;
      btn.innerText = "Finish & Lock Final Score";
    }
    return;
  }

  saveSessionToStorage(true, score, timeTaken);

  document.getElementById("app").innerHTML = `
    <div class="container">
      <div class="card" style="text-align:center; padding: 42px 20px; ${autoLockedByCheat ? "border-color: var(--danger);" : ""}">
        <span class="brand-badge" style="${autoLockedByCheat ? "color: var(--danger); border-color: var(--danger);" : ""}">
          ${autoLockedByCheat ? "🚨 AUTO-LOCKED (3/3 SCREEN EXITS)" : "FINAL RESULT LOCKED"}
        </span>
        <h1 style="margin: 12px 0;">${autoLockedByCheat ? `Quiz Terminated, ${escapeHtml(studentName)}` : `Well Done, ${escapeHtml(studentName)}!`}</h1>
        ${autoLockedByCheat ? `<p style="color: #fca5a5; font-weight: 600; margin-bottom: 12px;">You switched tabs/apps 3 times. Your attempt has been locked and reported to the Smart Board.</p>` : ""}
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
let tvPollInterval = null;
let lastBoardHash = "";

async function verifyAndRenderSmartBoard() {
  const app = document.getElementById("app");
  if (!tvKeyParam || tvKeyParam !== appSettings.tv_secret_key) {
    app.innerHTML = `
      <div class="container" style="margin-top: 80px;">
        <div class="card" style="text-align:center; border-color: var(--danger);">
          <span class="brand-badge" style="color: var(--danger); border-color: var(--danger);">ACCESS DENIED</span>
          <h2 style="color: var(--danger); margin-bottom: 10px;">Unauthorized Smart Board Link</h2>
          <p class="muted">This Smart Board link is invalid or has been replaced by the Admin. Request the new link from Admin.</p>
        </div>
      </div>`;
    return;
  }

  const liveQuizzes = allQuizzes.filter(q => q.is_active);
  if (!activeQuizId && liveQuizzes.length > 0) activeQuizId = liveQuizzes[0].id;

  app.innerHTML = `
    <div class="tv-container">
      <div class="tv-top">
        <div style="flex:1;">
          <span class="brand-badge"><span class="live-dot"></span>FUTURE TRACK COACHING • LIVE SMART BOARD</span>
          <h1 style="font-size: 1.7rem; margin-bottom: 4px;">Live Student Monitor &amp; Leaderboard</h1>
          <div class="tv-controls">
            <select id="tv-quiz-selector" style="max-width: 400px; margin: 0;" onchange="switchTvQuiz(this.value)">
              ${liveQuizzes.map(q => `<option value="${q.id}" ${q.id === activeQuizId ? "selected" : ""}>${escapeHtml(q.title)}</option>`).join("")}
            </select>
            <button class="btn btn-success" onclick="openQuizAnalytics(activeQuizId)">📊 Quiz Analytics</button>
          </div>
        </div>
        <div class="tv-qr-box">
          <div id="tv-qrcode"></div>
          <div>
            <strong style="font-size: 1.1rem; display:block; margin-bottom: 3px;">Scan QR to Join</strong>
            <span style="font-size: 0.85rem; color: #475569; display:block;">1 attempt per device</span>
            <span style="font-size: 0.85rem; color: #475569; display:block;">3-strike anti-cheat active</span>
          </div>
        </div>
      </div>

      <div id="tv-leaderboard"></div>
    </div>`;

  generateTvQrCode(activeQuizId);
  await loadSubmissions(activeQuizId);

  db.channel("smartboard-live")
    .on("postgres_changes", { event: "*", schema: "public", table: "submissions" }, () => {
      loadSubmissions(activeQuizId);
    })
    .on("postgres_changes", { event: "UPDATE", schema: "public", table: "settings" }, (payload) => {
      if (payload.new.tv_secret_key !== tvKeyParam) {
        window.location.reload();
      }
    })
    .subscribe();

  if (tvPollInterval) clearInterval(tvPollInterval);
  tvPollInterval = setInterval(() => {
    loadSubmissions(activeQuizId);
  }, 2500);
}

function generateTvQrCode(quizId) {
  const qrContainer = document.getElementById("tv-qrcode");
  if (!qrContainer || !quizId) return;
  qrContainer.innerHTML = "";
  const baseUrl = window.location.origin + window.location.pathname;
  const studentJoinUrl = `${baseUrl}?quiz=${encodeURIComponent(quizId)}`;
  new QRCode(qrContainer, { text: studentJoinUrl, width: 112, height: 112 });
}

async function switchTvQuiz(newQuizId) {
  activeQuizId = newQuizId;
  lastBoardHash = "";
  generateTvQrCode(newQuizId);
  await loadSubmissions(newQuizId);
}

async function loadSubmissions(quizId) {
  if (!quizId) return;
  const { data } = await db
    .from("submissions")
    .select("*")
    .eq("quiz_id", quizId)
    .order("answered_count", { ascending: false })
    .order("time_taken", { ascending: true });

  const freshData = data || [];

  freshData.sort((a, b) => {
    const aDone = a.status !== "in_progress";
    const bDone = b.status !== "in_progress";
    if (aDone && bDone) {
      if (b.score !== a.score) return b.score - a.score;
      return a.time_taken - b.time_taken;
    }
    if (aDone !== bDone) return aDone ? -1 : 1;
    return (b.answered_count || 0) - (a.answered_count || 0);
  });

  const newHash = JSON.stringify(freshData);
  if (newHash === lastBoardHash) return;
  lastBoardHash = newHash;
  submissions = freshData;

  const board = document.getElementById("tv-leaderboard");
  if (!board) return;

  if (submissions.length === 0) {
    board.innerHTML = `
      <div class="card" style="text-align:center; padding: 60px 20px;">
        <p class="muted" style="font-size: 1.2rem;">Waiting for students to scan the QR code and enter their name...</p>
      </div>`;
    return;
  }

  board.innerHTML = submissions.map((sub, index) => {
    const isLive = sub.status === "in_progress";
    const rankClass = !isLive && index === 0 ? "rank-1" : !isLive && index === 1 ? "rank-2" : !isLive && index === 2 ? "rank-3" : "";
    const attempted = (sub.answers || []).filter(a => a.selected >= 0).length;
    const blankCount = Math.max(0, sub.total - attempted);

    const statusBadge = isLive
      ? `<span class="live-status-pill status-live">● ATTEMPTED ${attempted}/${sub.total}${blankCount > 0 ? ` • ${blankCount} BLANK` : ""}</span>`
      : `<span class="live-status-pill status-done">✓ ATTEMPTED ${attempted}/${sub.total}${blankCount > 0 ? ` • ${blankCount} LEFT BLANK` : " • ALL ATTEMPTED"}</span>`;

    const exits = sub.tab_switches || 0;
    const cheatBadge = exits >= 3
      ? `<span class="alert-pill">🚨 AUTO-LOCKED (${exits}/3 EXITS)</span>`
      : exits > 0
      ? `<span class="alert-pill">⚠️ LEFT SCREEN (${exits}/3)</span>`
      : "";

    const miniBoxes = (sub.answers || []).map((ans, qIdx) => {
      const cls = ans.selected >= 0 ? "right" : "";
      return `<span class="q-box ${cls}">${qIdx + 1}</span>`;
    }).join("");

    const rankDisplay = isLive ? "•" : `#${index + 1}`;
    const scoreDisplay = isLive
      ? `<div class="score-pill" style="color: var(--warning);">Solving...</div>`
      : `<div class="score-pill">${sub.score} / ${sub.total} Score</div>`;

    return `
      <div class="leaderboard-row" onclick="openBreakdown('${sub.id}')">
        <div class="rank-badge ${rankClass}">${rankDisplay}</div>
        <div>
          <div class="student-header-line">
            <span class="student-title">${escapeHtml(sub.student_name)}</span>
            ${statusBadge} ${cheatBadge}
          </div>
          <div class="q-mini-grid">${miniBoxes}</div>
        </div>
        <div class="row-right-stats">
          ${scoreDisplay}
          <div class="time-pill">${isLive ? "In Progress" : "⏱ " + formatTime(sub.time_taken)}</div>
          <button class="btn btn-outline btn-sm hide-mobile">Open Sheet</button>
        </div>
      </div>`;
  }).join("");
}

function openBreakdown(subId) {
  const sub = submissions.find(s => s.id === subId);
  if (!sub) return;

  const attempted = (sub.answers || []).filter(a => a.selected >= 0).length;
  const blankCount = Math.max(0, sub.total - attempted);
  const isLive = sub.status === "in_progress";

  document.getElementById("modal-student-name").innerText = sub.student_name;
  document.getElementById("modal-student-meta").innerText =
    `${isLive ? "Live Score" : "Final Score"}: ${sub.score}/${sub.total} • Attempted: ${attempted}/${sub.total} (${blankCount} Blank) • Time: ${formatTime(sub.time_taken)} • Screen Exits: ${sub.tab_switches || 0}/3`;

  const list = document.getElementById("modal-questions-list");
  list.innerHTML = sub.answers.map((ans, idx) => {
    const isUnanswered = ans.selected < 0;
    const pickedText = isUnanswered ? "Left Blank (Not Attempted)" : ans.options[ans.selected];
    const correctText = ans.options[ans.correct];
    const cardClass = isUnanswered ? "" : (ans.isCorrect ? "correct" : "wrong");
    const colorStyle = isUnanswered ? "var(--muted)" : (ans.isCorrect ? "var(--success)" : "var(--danger)");

    return `
      <div class="review-item ${cardClass}">
        <div style="font-weight: 600; margin-bottom: 6px;">Q${idx + 1}. ${escapeHtml(ans.question)}</div>
        <div style="font-size: 0.94rem;">
          Student Answer: <strong style="color:${colorStyle}">${escapeHtml(pickedText)}</strong>
          ${!isUnanswered && !ans.isCorrect ? `<br/>Correct Answer: <strong style="color:var(--success)">${escapeHtml(correctText)}</strong>` : ""}
        </div>
      </div>`;
  }).join("");

  document.getElementById("breakdown-modal").classList.remove("hidden");
}

function closeModal() {
  document.getElementById("breakdown-modal").classList.add("hidden");
}

// ==========================================
// 5. HIDDEN TEACHER ADMIN PANEL (?mode=admin)
// ==========================================
function renderAdminLogin() {
  document.getElementById("app").innerHTML = `
    <div class="container" style="margin-top: 60px;">
      <div class="card">
        <span class="brand-badge">TEACHER ADMIN</span>
        <h2 style="margin-bottom: 12px;">Future Track Coaching Admin</h2>
        <input type="password" id="admin-pin-input" placeholder="Enter Admin Password" onkeyup="if(event.key==='Enter') checkAdminPin()" />
        <button class="btn btn-full" onclick="checkAdminPin()">Unlock Admin Dashboard</button>
      </div>
    </div>`;
}

function checkAdminPin() {
  const pin = document.getElementById("admin-pin-input").value.trim();
  if (pin !== appSettings.admin_pin) return alert("Incorrect Admin Password!");
  renderAdminDashboard();
}

function renderAdminDashboard() {
  const baseUrl = window.location.origin + window.location.pathname;
  const tvLink = `${baseUrl}?mode=tv&key=${appSettings.tv_secret_key}`;

  document.getElementById("app").innerHTML = `
    <div class="container" style="max-width: 960px;">
      <div class="brand-header">
        <span class="brand-badge">ADMIN CONTROL PANEL</span>
        <h1>Future Track Coaching Live Quizzes</h1>
      </div>

      <!-- Private Smart Board Link Control -->
      <div class="card">
        <h3>Private Smart Board Link (Operator Only)</h3>
        <p class="muted" style="margin: 6px 0 12px;">Share this link ONLY with the Smart Board operator. Generating a new link immediately blocks any previously shared link.</p>
        <input type="text" id="tv-link-box" value="${tvLink}" readonly />
        <div style="display:flex; gap:10px; flex-wrap:wrap;">
          <button class="btn" onclick="copyTvLink()">Copy Smart Board Link</button>
          <button class="btn btn-danger" onclick="rotateTvSecretKey()">Generate New Link (Block Old)</button>
        </div>
      </div>

      <!-- Manage Existing Quizzes, Analytics & Single-Student Delete -->
      <div class="card">
        <h3 style="margin-bottom: 14px;">Quizzes, Performance Analytics &amp; Student Manager</h3>
        ${allQuizzes.map(q => `
          <div class="quiz-item" style="padding: 14px 0; border-bottom: 1px solid var(--border); flex-wrap: wrap;">
            <div>
              <strong>${escapeHtml(q.title)}</strong>
              <span class="brand-badge" style="margin-left:8px;">${q.is_active ? "LIVE" : "HIDDEN"}</span>
              <div class="muted">${q.questions.length} Questions</div>
            </div>
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
              <button class="btn btn-sm btn-success" onclick="openQuizAnalytics('${q.id}')">📊 Analytics &amp; Students</button>
              <button class="btn btn-sm" onclick="openAdminQr('${q.id}', '${escapeHtml(q.title).replace(/'/g, "\\'")}')">Student QR</button>
              <button class="btn btn-sm btn-outline" onclick="toggleQuizActive('${q.id}', ${!q.is_active})">${q.is_active ? "Hide" : "Make Live"}</button>
              <button class="btn btn-sm btn-danger" onclick="clearQuizResults('${q.id}')">Clear All</button>
            </div>
          </div>
        `).join("")}
      </div>

      <!-- Quick Import Quiz via JSON or .json File -->
      <div class="card">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:10px;">
          <h3>Import Quiz via JSON / File</h3>
          <button class="btn btn-sm btn-outline" onclick="fillSampleJson()">Fill Sample Format</button>
        </div>
        <p class="muted" style="margin-bottom:10px;">Upload a <strong>.json</strong> file or paste your quiz JSON below to publish instantly.</p>
        <input type="file" id="json-file-input" accept=".json,application/json" onchange="handleJsonFileUpload(event)" style="margin-bottom:12px; color: var(--muted);" />
        <textarea id="json-quiz-input" rows="7" placeholder='{
  "title": "Class 12 Accountancy - Issue of Shares",
  "questions": [
    {
      "q": "Maximum amount of discount on reissue of forfeited shares cannot exceed:",
      "options": ["10% of face value", "Amount forfeited on those shares", "Paid-up value", "Called-up value"],
      "answer": 1
    }
  ]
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
  alert("Admin password updated in Supabase!");
}

// ==========================================
// 6. QUIZ ANALYTICS WITH GRAPHS & STUDENT DELETE
// ==========================================
let currentAnalyticsQuizId = null;
let analyticsCharts = [];

function destroyAnalyticsCharts() {
  analyticsCharts.forEach(ch => {
    try { ch.destroy(); } catch (e) {}
  });
  analyticsCharts = [];
}

async function openQuizAnalytics(quizId) {
  currentAnalyticsQuizId = quizId;
  const quiz = allQuizzes.find(q => q.id === quizId);
  if (!quiz) return;

  destroyAnalyticsCharts();
  document.getElementById("analytics-quiz-title").innerText = quiz.title;
  document.getElementById("analytics-quiz-meta").innerText = "Loading student performance data...";
  document.getElementById("analytics-body").innerHTML = `<p class="muted">Calculating batch averages and building graphs...</p>`;
  document.getElementById("analytics-modal").classList.remove("hidden");

  const { data, error } = await db
    .from("submissions")
    .select("*")
    .eq("quiz_id", quizId)
    .order("score", { ascending: false })
    .order("time_taken", { ascending: true });

  if (error) {
    document.getElementById("analytics-body").innerHTML = `<p style="color:var(--danger);">Error: ${error.message}</p>`;
    return;
  }

  const rows = data || [];
  const totalStudents = rows.length;
  const totalQ = quiz.questions.length;

  if (totalStudents === 0) {
    document.getElementById("analytics-quiz-meta").innerText = "0 Attempts Recorded";
    document.getElementById("analytics-body").innerHTML = `<p class="muted">No students have attempted this quiz yet.</p>`;
    return;
  }

  const sumScores = rows.reduce((acc, r) => acc + r.score, 0);
  const avgScore = +(sumScores / totalStudents).toFixed(2);
  const avgPercent = Math.round((avgScore / totalQ) * 100);

  const highPerformers = rows.filter(r => (r.score / totalQ) >= 0.80);
  const goodTier = rows.filter(r => (r.score / totalQ) >= 0.60 && (r.score / totalQ) < 0.80);
  const midTier = rows.filter(r => (r.score / totalQ) >= 0.40 && (r.score / totalQ) < 0.60);
  const lowScorers = rows.filter(r => (r.score / totalQ) < 0.40);

  const aboveAvgStudents = rows.filter(r => r.score > avgScore);
  const belowAvgStudents = rows.filter(r => r.score < avgScore);

  document.getElementById("analytics-quiz-meta").innerText =
    `${totalStudents} Students • Batch Average: ${avgScore} / ${totalQ} (${avgPercent}%)`;

  const questionStats = quiz.questions.map((qItem, qIdx) => {
    let correctCount = 0;
    let attemptedCount = 0;
    const wrongStudents = [];

    rows.forEach(student => {
      const ansObj = (student.answers || [])[qIdx];
      if (!ansObj || ansObj.selected < 0) return;
      attemptedCount++;
      if (ansObj.isCorrect) {
        correctCount++;
      } else {
        wrongStudents.push(`${student.student_name} (picked "${qItem.options[ansObj.selected]}")`);
      }
    });

    const accuracy = attemptedCount > 0 ? Math.round((correctCount / attemptedCount) * 100) : 0;
    return {
      qIdx,
      question: qItem.q,
      correctOption: qItem.options[qItem.answer],
      correctCount,
      attemptedCount,
      accuracy,
      wrongStudents
    };
  });

  const hardestQuestions = [...questionStats].sort((a, b) => a.accuracy - b.accuracy);
  const isAdminView = mode === "admin";

  document.getElementById("analytics-body").innerHTML = `
    <div class="stats-grid-4">
      <div class="stat-box">
        <strong style="color:#60a5fa;">${avgScore} / ${totalQ}</strong>
        <span class="muted">Batch Average (${avgPercent}%)</span>
      </div>
      <div class="stat-box">
        <strong style="color:var(--success);">${highPerformers.length}</strong>
        <span class="muted">Top Scorers (≥80%)</span>
      </div>
      <div class="stat-box">
        <strong style="color:#38bdf8;">${aboveAvgStudents.length}</strong>
        <span class="muted">Above Average</span>
      </div>
      <div class="stat-box">
        <strong style="color:var(--danger);">${lowScorers.length}</strong>
        <span class="muted">Low Marks (&lt;40%)</span>
      </div>
    </div>

    <div class="charts-grid-2">
      <div class="chart-card">
        <h4>Performance Tier Distribution</h4>
        <div class="chart-canvas-wrap">
          <canvas id="tier-doughnut-chart"></canvas>
        </div>
      </div>
      <div class="chart-card">
        <h4>Student Scores vs. Batch Average (${avgScore})</h4>
        <div class="chart-canvas-wrap">
          <canvas id="student-scores-chart"></canvas>
        </div>
      </div>
    </div>

    <div class="chart-card" style="margin-bottom: 16px;">
      <h4>Question-by-Question Accuracy (%)</h4>
      <div class="chart-canvas-wrap" style="height: 210px;">
        <canvas id="question-accuracy-chart"></canvas>
      </div>
    </div>

    <div class="analytics-section">
      <h4>Student Performance Breakdown</h4>
      <p style="margin-bottom:6px; font-size:0.92rem;">
        <strong style="color:var(--success);">🌟 Good / High Marks (≥80%):</strong>
        ${highPerformers.length ? highPerformers.map(s => `${escapeHtml(s.student_name)} (${s.score}/${totalQ})`).join(", ") : "None yet"}
      </p>
      <p style="margin-bottom:6px; font-size:0.92rem;">
        <strong style="color:#60a5fa;">📈 Above Class Average (&gt;${avgScore}):</strong>
        ${aboveAvgStudents.length ? aboveAvgStudents.map(s => `${escapeHtml(s.student_name)} (${s.score})`).join(", ") : "None"}
      </p>
      <p style="margin-bottom:6px; font-size:0.92rem;">
        <strong style="color:var(--warning);">📉 Below Class Average (&lt;${avgScore}):</strong>
        ${belowAvgStudents.length ? belowAvgStudents.map(s => `${escapeHtml(s.student_name)} (${s.score})`).join(", ") : "None"}
      </p>
      <p style="font-size:0.92rem;">
        <strong style="color:var(--danger);">⚠️ Needs Extra Practice (&lt;40%):</strong>
        ${lowScorers.length ? lowScorers.map(s => `${escapeHtml(s.student_name)} (${s.score}/${totalQ})`).join(", ") : "None"}
      </p>
    </div>

    <div class="analytics-section">
      <h4>Question-by-Question Analysis (Sorted from Most Missed to Easiest)</h4>
      ${hardestQuestions.map(qs => {
        const barColor = qs.accuracy >= 75 ? "var(--success)" : qs.accuracy >= 45 ? "var(--warning)" : "var(--danger)";
        return `
          <div class="review-item" style="margin-bottom:10px;">
            <div style="display:flex; justify-content:space-between; gap:8px; font-weight:600;">
              <span>Q${qs.qIdx + 1}. ${escapeHtml(qs.question)}</span>
              <span style="color:${barColor}; white-space:nowrap;">${qs.accuracy}% Correct (${qs.correctCount}/${qs.attemptedCount})</span>
            </div>
            <div class="acc-bar-bg">
              <div class="acc-bar-fill" style="width:${qs.accuracy}%; background:${barColor};"></div>
            </div>
            <div style="font-size:0.85rem; margin-top:4px;">
              <span style="color:var(--success);">✔ Right Answer: <strong>${escapeHtml(qs.correctOption)}</strong></span><br/>
              <span style="color:var(--danger);">✘ Got it Wrong (${qs.wrongStudents.length}):</span>
              <span class="muted">${qs.wrongStudents.length ? escapeHtml(qs.wrongStudents.join(", ")) : "Nobody got this wrong!"}</span>
            </div>
          </div>`;
      }).join("")}
    </div>

    <div class="analytics-section">
      <h4>Student Entries (${rows.length})</h4>
      ${rows.map(sub => {
        const att = (sub.answers || []).filter(a => a.selected >= 0).length;
        const blk = Math.max(0, sub.total - att);
        return `
          <div class="quiz-item" style="padding:10px 0; border-bottom:1px solid var(--border); flex-wrap:wrap;">
            <div>
              <strong>${escapeHtml(sub.student_name)}</strong>
              <span class="muted"> • Score: ${sub.score}/${sub.total} • Attempted: ${att}/${sub.total} (${blk} Blank) • Time: ${formatTime(sub.time_taken)}</span>
              <div class="muted" style="font-size:0.8rem;">
                Screen Exits: ${sub.tab_switches || 0}/3 • Status: ${sub.status}
              </div>
            </div>
            ${isAdminView ? `
              <button class="btn btn-sm btn-danger" onclick="deleteSingleStudent('${sub.id}', '${escapeHtml(sub.student_name).replace(/'/g, "\\'")}')">
                🗑️ Delete Entry
              </button>` : ""}
          </div>`;
      }).join("")}
    </div>
  `;

  if (typeof Chart !== "undefined") {
    Chart.defaults.color = "#94a3b8";
    Chart.defaults.borderColor = "rgba(255, 255, 255, 0.08)";

    const tierCtx = document.getElementById("tier-doughnut-chart");
    if (tierCtx) {
      analyticsCharts.push(new Chart(tierCtx, {
        type: "doughnut",
        data: {
          labels: ["Top (≥80%)", "Good (60-79%)", "Average (40-59%)", "Low (<40%)"],
          datasets: [{
            data: [highPerformers.length, goodTier.length, midTier.length, lowScorers.length],
            backgroundColor: ["#10b981", "#3b82f6", "#f59e0b", "#ef4444"],
            borderWidth: 0
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          cutout: "62%",
          plugins: { legend: { position: "bottom", labels: { boxWidth: 12, padding: 10 } } }
        }
      }));
    }

    const scoreCtx = document.getElementById("student-scores-chart");
    if (scoreCtx) {
      analyticsCharts.push(new Chart(scoreCtx, {
        data: {
          labels: rows.map(r => r.student_name),
          datasets: [
            {
              type: "bar",
              label: "Student Score",
              data: rows.map(r => r.score),
              backgroundColor: rows.map(r => r.score >= avgScore ? "rgba(16, 185, 129, 0.78)" : "rgba(59, 130, 246, 0.75)"),
              borderRadius: 6
            },
            {
              type: "line",
              label: "Batch Average",
              data: rows.map(() => avgScore),
              borderColor: "#fbbf24",
              borderDash: [6, 6],
              borderWidth: 2,
              pointRadius: 0
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          scales: {
            y: { beginAtZero: true, max: totalQ }
          },
          plugins: { legend: { position: "bottom", labels: { boxWidth: 12 } } }
        }
      }));
    }

    const qCtx = document.getElementById("question-accuracy-chart");
    if (qCtx) {
      analyticsCharts.push(new Chart(qCtx, {
        type: "bar",
        data: {
          labels: questionStats.map(q => "Q" + (q.qIdx + 1)),
          datasets: [{
            label: "Accuracy %",
            data: questionStats.map(q => q.accuracy),
            backgroundColor: questionStats.map(q =>
              q.accuracy >= 75 ? "rgba(16, 185, 129, 0.8)" :
              q.accuracy >= 45 ? "rgba(245, 158, 11, 0.8)" :
              "rgba(239, 68, 68, 0.8)"
            ),
            borderRadius: 6
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          scales: {
            y: { beginAtZero: true, max: 100 }
          },
          plugins: { legend: { display: false } }
        }
      }));
    }
  }
}

async function deleteSingleStudent(subId, studentName) {
  if (!confirm(`Delete ${studentName}'s result permanently? They will also be able to re-attempt if needed.`)) return;
  const { error } = await db.from("submissions").delete().eq("id", subId);
  if (error) return alert("Failed to delete: " + error.message);
  await openQuizAnalytics(currentAnalyticsQuizId);
}

function closeAnalyticsModal() {
  destroyAnalyticsCharts();
  document.getElementById("analytics-modal").classList.add("hidden");
}

// ==========================================
// 7. JSON IMPORT & MANUAL BUILDER
// ==========================================
function handleJsonFileUpload(event) {
  const file = event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (e) => {
    document.getElementById("json-quiz-input").value = e.target.result;
  };
  reader.readAsText(file);
}

function fillSampleJson() {
  const sample = {
    title: "Class 11 Statistics - Rank Correlation (With Table & Diagram Support)",
    questions: [
      {
        q: "Calculate Spearman's rank correlation coefficient for the given data:",
        table: [
          ["Judge X", 1, 2, 3, 4, 5],
          ["Judge Y", 5, 4, 3, 2, 1]
        ],
        options: ["-1.0", "+1.0", "0.0", "-0.5"],
        answer: 0
      },
      {
        q: "Optional diagram example: paste an image URL or Base64 string in 'image' if needed.",
        image: "",
        options: ["Option A", "Option B", "Option C", "Option D"],
        answer: 0
      }
    ]
  };
  document.getElementById("json-quiz-input").value = JSON.stringify(sample, null, 2);
}

async function importQuizFromJson() {
  const raw = document.getElementById("json-quiz-input").value.trim();
  if (!raw) return alert("Please paste JSON or select a .json file first!");

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return alert("Invalid JSON format! Check for missing commas or quotes.\n\nError: " + err.message);
  }

  let title = "";
  let questions = [];

  if (Array.isArray(parsed)) {
    title = prompt("Enter a Quiz Title for these " + parsed.length + " questions:");
    if (!title || !title.trim()) return;
    title = title.trim();
    questions = parsed;
  } else if (parsed && typeof parsed === "object") {
    title = (parsed.title || "").trim();
    questions = parsed.questions || [];
    if (!title) {
      title = prompt("Enter a Quiz Title:");
      if (!title || !title.trim()) return;
      title = title.trim();
    }
  }

  if (!Array.isArray(questions) || questions.length === 0) {
    return alert("No questions found in JSON! Make sure there is a 'questions' array.");
  }

  for (let i = 0; i < questions.length; i++) {
    const item = questions[i];
    if (!item.q || !Array.isArray(item.options) || item.options.length < 2 || typeof item.answer !== "number") {
      return alert(`Question #${i + 1} is invalid. Each item needs "q", "options" array, and numeric "answer" index (0 for Option A, 1 for B, 2 for C, 3 for D).`);
    }
  }

  const newId = "quiz_" + Date.now();
  const { error } = await db.from("quizzes").insert([{
    id: newId,
    title,
    is_active: true,
    questions
  }]);

  if (error) return alert("Database error: " + error.message);

  localStorage.removeItem("ftc_quizzes");
  alert(`Successfully imported "${title}" (${questions.length} questions)!`);
  window.location.reload();
}

let builderCount = 0;
function addQuestionField() {
  builderCount++;
  const container = document.getElementById("admin-questions-builder");
  const div = document.createElement("div");
  div.className = "review-item";
  div.innerHTML = `
    <strong>Question ${builderCount}</strong>
    <input type="text" class="q-text" placeholder="Enter question text..." />
    <div class="grid-2">
      <input type="text" class="q-opt0" placeholder="Option A" />
      <input type="text" class="q-opt1" placeholder="Option B" />
      <input type="text" class="q-opt2" placeholder="Option C" />
      <input type="text" class="q-opt3" placeholder="Option D" />
    </div>
    <label class="muted">Correct Option:</label>
    <select class="q-ans">
      <option value="0">Option A</option>
      <option value="1">Option B</option>
      <option value="2">Option C</option>
      <option value="3">Option D</option>
    </select>`;
  container.appendChild(div);
}

async function saveNewQuiz() {
  const title = document.getElementById("new-quiz-title").value.trim();
  if (!title) return alert("Enter a quiz title!");

  const blocks = document.querySelectorAll("#admin-questions-builder .review-item");
  const questions = [];
  blocks.forEach(b => {
    const q = b.querySelector(".q-text").value.trim();
    const options = [
      b.querySelector(".q-opt0").value.trim(),
      b.querySelector(".q-opt1").value.trim(),
      b.querySelector(".q-opt2").value.trim(),
      b.querySelector(".q-opt3").value.trim()
    ];
    const answer = parseInt(b.querySelector(".q-ans").value, 10);
    if (q && options.every(o => o !== "")) {
      questions.push({ q, options, answer });
    }
  });

  if (questions.length === 0) return alert("Add at least 1 complete question with all 4 options!");

  const newId = "quiz_" + Date.now();
  const { error } = await db.from("quizzes").insert([{ id: newId, title, is_active: true, questions }]);
  if (error) return alert("Error saving quiz: " + error.message);

  localStorage.removeItem("ftc_quizzes");
  alert("Quiz published successfully!");
  window.location.reload();
}

async function toggleQuizActive(quizId, makeActive) {
  await db.from("quizzes").update({ is_active: makeActive }).eq("id", quizId);
  localStorage.removeItem("ftc_quizzes");
  window.location.reload();
}

async function clearQuizResults(quizId) {
  if (!confirm("Delete ALL student submissions for this quiz?")) return;
  await db.from("submissions").delete().eq("quiz_id", quizId);
  localStorage.removeItem("ftc_session_" + quizId);
  alert("Smart Board cleared for this quiz!");
}

function copyTvLink() {
  const box = document.getElementById("tv-link-box");
  box.select();
  navigator.clipboard.writeText(box.value);
  alert("Private Smart Board link copied!");
}

async function rotateTvSecretKey() {
  const newKey = "ftc-" + Math.random().toString(36).substring(2, 10);
  await db.from("settings").update({ tv_secret_key: newKey }).eq("id", 1);
  appSettings.tv_secret_key = newKey;
  localStorage.setItem("ftc_settings", JSON.stringify(appSettings));
  renderAdminDashboard();
  alert("New Smart Board link generated! Any previous link is now blocked.");
}

function openAdminQr(quizId, title) {
  const baseUrl = window.location.origin + window.location.pathname;
  const studentUrl = `${baseUrl}?quiz=${encodeURIComponent(quizId)}`;
  document.getElementById("qr-modal-title").innerText = title;
  document.getElementById("admin-qr-link").value = studentUrl;

  const box = document.getElementById("admin-qr-box");
  box.innerHTML = "";
  new QRCode(box, { text: studentUrl, width: 180, height: 180 });
  document.getElementById("qr-modal").classList.remove("hidden");
}

function closeQrModal() {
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
