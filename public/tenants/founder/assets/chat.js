/**
 * ============================================================
 * TheFounderAI — Unified Chat Studio Client Logic
 * Canonical Mount: /founder/chat
 * ============================================================
 */

document.addEventListener('DOMContentLoaded', () => {
  const API_BASE = '/api/tenants/founder';

  // DOM Elements
  const chatForm = document.getElementById('chat-form');
  const promptInput = document.getElementById('prompt-input');
  const sendBtn = document.getElementById('send-btn');
  const micBtn = document.getElementById('mic-btn');
  const heroSection = document.getElementById('hero-section');
  const chatViewport = document.getElementById('chat-viewport');
  const messagesContainer = document.getElementById('messages-container');
  const streamIndicator = document.getElementById('stream-indicator');
  const stopStreamBtn = document.getElementById('stop-stream-btn');
  const newChatBtn = document.getElementById('new-chat-btn');

  // Mobile Navigation Drawer
  const chatMenuToggle = document.getElementById('chat-menu-toggle') || document.querySelector('.menu-toggle');
  const chatNavLinks = document.querySelector('.nav-links');
  chatMenuToggle?.addEventListener('click', () => {
    const open = chatNavLinks.classList.toggle('open');
    chatMenuToggle.setAttribute('aria-expanded', String(open));
  });
  chatNavLinks?.querySelectorAll('a').forEach((link) => {
    link.addEventListener('click', () => {
      chatNavLinks.classList.remove('open');
      chatMenuToggle?.setAttribute('aria-expanded', 'false');
    });
  });

  // Model Selector
  const modelPillBtn = document.getElementById('model-pill-btn');
  const modelMenu = document.getElementById('model-menu');
  const currentModelName = document.getElementById('current-model-name');
  let selectedModel = 'deepseek-chat';

  // Plus Dropdown Menu
  const pillPlusBtn = document.getElementById('pill-plus-btn');
  const plusPopupMenu = document.getElementById('plus-popup-menu');
  const menuUploadBrain = document.getElementById('menu-upload-brain');
  const menuViewBrain = document.getElementById('menu-view-brain');

  // Brain Modal Elements
  const openBrainBtn = document.getElementById('open-brain-btn');
  const brainModal = document.getElementById('brain-modal');
  const closeBrainModal = document.getElementById('close-brain-modal');
  const doneBrainBtn = document.getElementById('done-brain-btn');
  const dropzoneBox = document.getElementById('dropzone-box');
  const brainFileInput = document.getElementById('brain-file-input');
  const toggleManualNoteBtn = document.getElementById('toggle-manual-note-btn');
  const manualNoteContainer = document.getElementById('manual-note-container');
  const manualTitleInput = document.getElementById('manual-title-input');
  const manualTextInput = document.getElementById('manual-text-input');
  const saveManualNoteBtn = document.getElementById('save-manual-note-btn');
  const uploadProgressCard = document.getElementById('upload-progress-card');
  const uploadFilename = document.getElementById('upload-filename');
  const uploadStatusText = document.getElementById('upload-status-text');
  const brainItemsList = document.getElementById('brain-items-list');
  const storedDocsCount = document.getElementById('stored-docs-count');
  const brainCountBadge = document.getElementById('brain-count-badge');
  const refreshBrainBtn = document.getElementById('refresh-brain-btn');
  const adminTokenInput = document.getElementById('admin-token-input');
  const saveTokenBtn = document.getElementById('save-token-btn');

  // State
  let messageHistory = [];
  let isStreaming = false;
  let abortController = null;
  let adminToken = sessionStorage.getItem('founderAdminToken') || '';

  if (adminTokenInput && adminToken) {
    adminTokenInput.value = adminToken;
  }

  saveTokenBtn?.addEventListener('click', () => {
    adminToken = (adminTokenInput?.value || '').trim();
    if (adminToken) {
      sessionStorage.setItem('founderAdminToken', adminToken);
      alert('Admin token disimpan untuk sesi ini.');
    } else {
      sessionStorage.removeItem('founderAdminToken');
      alert('Admin token dihapus.');
    }
    loadBrainDocuments();
  });

  function getAuthHeaders(extraHeaders = {}) {
    const headers = { ...extraHeaders };
    if (adminToken) {
      headers['x-founder-admin-token'] = adminToken;
      headers['Authorization'] = `Bearer ${adminToken}`;
    }
    return headers;
  }

  // ─── MODEL SELECTOR ───
  modelPillBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    modelMenu.style.display = modelMenu.style.display === 'block' ? 'none' : 'block';
  });

  document.querySelectorAll('.model-menu-item').forEach(item => {
    item.addEventListener('click', () => {
      document.querySelectorAll('.model-menu-item').forEach(el => el.classList.remove('active'));
      item.classList.add('active');
      selectedModel = item.getAttribute('data-model');
      currentModelName.textContent = item.getAttribute('data-short');
      modelMenu.style.display = 'none';
    });
  });

  // ─── PLUS POPUP MENU ───
  pillPlusBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const rect = pillPlusBtn.getBoundingClientRect();
    plusPopupMenu.style.top = `${rect.top - 120}px`;
    plusPopupMenu.style.left = `${rect.left}px`;
    plusPopupMenu.style.display = plusPopupMenu.style.display === 'block' ? 'none' : 'block';
  });

  menuUploadBrain?.addEventListener('click', () => {
    plusPopupMenu.style.display = 'none';
    openModal();
    brainFileInput.click();
  });

  menuViewBrain?.addEventListener('click', () => {
    plusPopupMenu.style.display = 'none';
    openModal();
  });

  // Close menus on click outside
  document.addEventListener('click', (e) => {
    if (modelPillBtn && modelMenu && !modelPillBtn.contains(e.target) && !modelMenu.contains(e.target)) {
      modelMenu.style.display = 'none';
    }
    if (pillPlusBtn && plusPopupMenu && !pillPlusBtn.contains(e.target) && !plusPopupMenu.contains(e.target)) {
      plusPopupMenu.style.display = 'none';
    }
  });

  // ─── BRAIN MODAL ───
  function openModal() {
    if (brainModal) brainModal.style.display = 'flex';
    loadBrainDocuments();
  }

  function closeModal() {
    if (brainModal) brainModal.style.display = 'none';
    if (uploadProgressCard) uploadProgressCard.style.display = 'none';
  }

  openBrainBtn?.addEventListener('click', openModal);
  closeBrainModal?.addEventListener('click', closeModal);
  doneBrainBtn?.addEventListener('click', closeModal);

  brainModal?.addEventListener('click', (e) => {
    if (e.target === brainModal) closeModal();
  });

  // Dropzone click & drag-drop
  dropzoneBox?.addEventListener('click', () => brainFileInput.click());

  ['dragenter', 'dragover'].forEach(eventName => {
    dropzoneBox?.addEventListener(eventName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropzoneBox.style.borderColor = '#60a5fa';
    }, false);
  });

  ['dragleave', 'drop'].forEach(eventName => {
    dropzoneBox?.addEventListener(eventName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropzoneBox.style.borderColor = 'rgba(59, 130, 246, 0.35)';
    }, false);
  });

  dropzoneBox?.addEventListener('drop', (e) => {
    const dt = e.dataTransfer;
    const files = dt.files;
    if (files.length > 0) handleFileUpload(files[0]);
  });

  brainFileInput?.addEventListener('change', (e) => {
    if (e.target.files.length > 0) {
      handleFileUpload(e.target.files[0]);
      brainFileInput.value = '';
    }
  });

  // Toggle Manual Notes
  toggleManualNoteBtn?.addEventListener('click', () => {
    const isHidden = manualNoteContainer.style.display === 'none';
    manualNoteContainer.style.display = isHidden ? 'flex' : 'none';
    toggleManualNoteBtn.querySelector('span').textContent = isHidden
      ? '- Tutup Catatan Manual'
      : '+ Tulis Catatan Pengetahuan Manual';
  });

  // Save Manual Note
  saveManualNoteBtn?.addEventListener('click', async () => {
    const title = (manualTitleInput.value || '').trim() || 'Catatan Manual';
    const text = (manualTextInput.value || '').trim();

    if (!text) {
      alert('Tuliskan isi pengetahuan terlebih dahulu.');
      return;
    }

    saveManualNoteBtn.disabled = true;
    saveManualNoteBtn.textContent = 'Menyimpan...';

    try {
      const res = await fetch(`${API_BASE}/brain/upload`, {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          title,
          filename: `${title.toLowerCase().replace(/\s+/g, '_')}.txt`,
          textContent: text,
          mimeType: 'text/plain',
          size: text.length
        })
      });

      const data = await res.json();
      if (res.ok && data.success) {
        manualTitleInput.value = '';
        manualTextInput.value = '';
        manualNoteContainer.style.display = 'none';
        toggleManualNoteBtn.querySelector('span').textContent = '+ Tulis Catatan Pengetahuan Manual';
        loadBrainDocuments();
      } else {
        alert(`Gagal menyimpan: ${data.error || 'Terjadi kesalahan'}`);
      }
    } catch (err) {
      alert(`Error: ${err.message}`);
    } finally {
      saveManualNoteBtn.disabled = false;
      saveManualNoteBtn.textContent = 'Simpan ke Brain Firestore';
    }
  });

  // File Upload Ingestion
  async function handleFileUpload(file) {
    const allowed = ['.pdf', '.txt', '.md', '.json'];
    const ext = '.' + file.name.split('.').pop().toLowerCase();
    if (!allowed.includes(ext)) {
      alert('Hanya file PDF, TXT, MD, atau JSON yang didukung.');
      return;
    }

    uploadProgressCard.style.display = 'block';
    uploadFilename.textContent = file.name;
    uploadStatusText.textContent = 'Membaca file...';

    const reader = new FileReader();

    if (ext === '.pdf') {
      reader.onload = async () => {
        try {
          const base64Data = reader.result.split(',')[1];
          uploadStatusText.textContent = 'Mengekstrak teks & menyimpan ke Firestore...';

          const response = await fetch(`${API_BASE}/brain/upload`, {
            method: 'POST',
            headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              title: file.name.replace(/\.[^/.]+$/, ''),
              filename: file.name,
              mimeType: file.type || 'application/pdf',
              base64Data,
              size: file.size
            })
          });

          const data = await response.json();
          if (response.ok && data.success) {
            uploadStatusText.textContent = '✅ Berhasil disimpan!';
            setTimeout(() => {
              uploadProgressCard.style.display = 'none';
              loadBrainDocuments();
            }, 1000);
          } else {
            uploadStatusText.textContent = `❌ ${data.error || 'Gagal menyimpan'}`;
          }
        } catch (e) {
          uploadStatusText.textContent = `❌ Error: ${e.message}`;
        }
      };
      reader.readAsDataURL(file);
    } else {
      reader.onload = async () => {
        try {
          const textContent = reader.result;
          uploadStatusText.textContent = 'Menyimpan teks ke Firestore...';

          const response = await fetch(`${API_BASE}/brain/upload`, {
            method: 'POST',
            headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              title: file.name.replace(/\.[^/.]+$/, ''),
              filename: file.name,
              mimeType: file.type || 'text/plain',
              textContent,
              size: file.size
            })
          });

          const data = await response.json();
          if (response.ok && data.success) {
            uploadStatusText.textContent = '✅ Berhasil disimpan!';
            setTimeout(() => {
              uploadProgressCard.style.display = 'none';
              loadBrainDocuments();
            }, 1000);
          } else {
            uploadStatusText.textContent = `❌ ${data.error || 'Gagal'}`;
          }
        } catch (e) {
          uploadStatusText.textContent = `❌ Error: ${e.message}`;
        }
      };
      reader.readAsText(file);
    }
  }

  // Load Brain Documents List
  async function loadBrainDocuments() {
    try {
      const res = await fetch(`${API_BASE}/brain`, {
        headers: getAuthHeaders()
      });
      const json = await res.json();

      if (res.ok && json.success && Array.isArray(json.data)) {
        const count = json.data.length;
        if (storedDocsCount) storedDocsCount.textContent = count;
        if (brainCountBadge) brainCountBadge.textContent = count;

        if (count === 0) {
          brainItemsList.innerHTML = `
            <div class="empty-brain-state" id="empty-brain-state">
              Belum ada dokumen brain. Unggah file untuk memberi memori cerdas kepada TheFounderAI!
            </div>
          `;
          return;
        }

        brainItemsList.innerHTML = '';
        json.data.forEach(item => {
          const card = document.createElement('div');
          card.className = 'brain-item-card';

          const dateStr = item.createdAt ? new Date(item.createdAt).toLocaleDateString('id-ID', {
            day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'
          }) : '';

          card.innerHTML = `
            <div class="brain-item-info">
              <span class="brain-item-title">${escapeHtml(item.title || item.filename)}</span>
              <span class="brain-item-meta">${escapeHtml(item.filename)} • ${formatBytes(item.size || 0)} • ${dateStr}</span>
            </div>
            <button type="button" class="btn-delete-brain" data-id="${item.id}" title="Hapus Dokumen">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
              </svg>
            </button>
          `;

          const delBtn = card.querySelector('.btn-delete-brain');
          delBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            deleteBrainDocument(item.id, item.title || item.filename);
          });

          brainItemsList.appendChild(card);
        });
      } else {
        if (storedDocsCount) storedDocsCount.textContent = '0';
        if (brainCountBadge) brainCountBadge.textContent = '0';
      }
    } catch (e) {
      console.warn('Gagal memuat brain docs:', e);
    }
  }

  // Delete Brain Document
  async function deleteBrainDocument(id, title) {
    if (!confirm(`Hapus "${title}" dari koleksi brain?`)) return;

    try {
      const res = await fetch(`${API_BASE}/brain/${id}`, {
        method: 'DELETE',
        headers: getAuthHeaders()
      });
      const data = await res.json();
      if (res.ok && data.success) {
        loadBrainDocuments();
      } else {
        alert(`Gagal menghapus: ${data.error || 'Terjadi kesalahan'}`);
      }
    } catch (e) {
      alert(`Error: ${e.message}`);
    }
  }

  refreshBrainBtn?.addEventListener('click', loadBrainDocuments);
  loadBrainDocuments();

  // ─── DYNAMIC TEXTAREA AUTO-RESIZE & KEY HANDLING ───
  function adjustTextareaHeight() {
    promptInput.style.height = 'auto';
    promptInput.style.height = `${Math.min(promptInput.scrollHeight, 180)}px`;
  }

  promptInput?.addEventListener('input', adjustTextareaHeight);

  // Enter = newline, Ctrl+Enter / Cmd+Enter = send
  promptInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      chatForm?.requestSubmit();
    }
  });

  // Prompt Cards Click Handler
  document.querySelectorAll('.prompt-card[data-prompt]').forEach((card) => {
    card.addEventListener('click', () => {
      const promptText = card.getAttribute('data-prompt');
      if (promptText && promptInput) {
        promptInput.value = promptText;
        adjustTextareaHeight();
        chatForm?.requestSubmit();
      }
    });
  });

  // URL query parameter ?prompt= support
  const urlParams = new URLSearchParams(window.location.search);
  const initialPrompt = urlParams.get('prompt');
  if (initialPrompt && promptInput) {
    promptInput.value = initialPrompt;
    adjustTextareaHeight();
    setTimeout(() => chatForm?.requestSubmit(), 200);
  }

  // ─── CHAT FORM SUBMIT ───
  chatForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const prompt = promptInput.value.trim();
    if (!prompt || isStreaming) return;

    // Reset textarea
    promptInput.value = '';
    promptInput.style.height = '40px';

    // Reveal chat viewport & hide hero
    if (heroSection) heroSection.style.display = 'none';
    if (chatViewport) chatViewport.style.display = 'flex';

    // Append user message
    appendUserMessage(prompt);

    // Stream model response
    await streamModelResponse(prompt);
  });

  // Reset / New Chat
  newChatBtn?.addEventListener('click', () => {
    if (isStreaming && abortController) abortController.abort();
    messageHistory = [];
    messagesContainer.innerHTML = '';
    if (chatViewport) chatViewport.style.display = 'none';
    if (heroSection) heroSection.style.display = 'flex';
    promptInput.value = '';
    promptInput.style.height = '40px';
    promptInput.focus();
  });

  // Speech Recognition (Voice)
  if ('webkitSpeechRecognition' in window || 'SpeechRecognition' in window) {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    const recognition = new SpeechRecognition();
    recognition.lang = 'id-ID';
    recognition.continuous = false;
    recognition.interimResults = false;

    let isListening = false;
    micBtn?.addEventListener('click', () => {
      if (isListening) {
        recognition.stop();
        return;
      }
      try {
        recognition.start();
        isListening = true;
        micBtn.style.color = '#ef4444';
      } catch (e) {}
    });

    recognition.onresult = (event) => {
      const transcript = event.results[0][0].transcript;
      promptInput.value = promptInput.value ? `${promptInput.value} ${transcript}` : transcript;
      adjustTextareaHeight();
      promptInput.focus();
    };

    recognition.onend = () => {
      isListening = false;
      micBtn.style.color = '';
    };

    recognition.onerror = () => {
      isListening = false;
      micBtn.style.color = '';
    };
  } else {
    if (micBtn) micBtn.style.display = 'none';
  }

  // ─── MESSAGE RENDERING ───
  function appendUserMessage(text) {
    const row = document.createElement('div');
    row.className = 'message-row-user';

    const bubble = document.createElement('div');
    bubble.className = 'user-bubble';
    bubble.textContent = text;

    row.appendChild(bubble);
    messagesContainer.appendChild(row);
    scrollToBottom();

    messageHistory.push({ role: 'user', parts: [{ text }] });
  }

  async function streamModelResponse(userPrompt) {
    isStreaming = true;
    abortController = new AbortController();

    // Show stream indicator
    streamIndicator.style.display = 'flex';

    // Model message container with natural transparent text
    const row = document.createElement('div');
    row.className = 'message-row-model';

    const header = document.createElement('div');
    header.className = 'model-header';
    header.innerHTML = `
      <div class="model-avatar-icon">T</div>
      <span class="model-name">TheFounderAI</span>
    `;

    const contentElem = document.createElement('div');
    contentElem.className = 'model-content';

    row.appendChild(header);
    row.appendChild(contentElem);
    messagesContainer.appendChild(row);

    scrollToBottom();

    let fullResponseText = '';

    try {
      const response = await fetch(`${API_BASE}/stream`, {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        signal: abortController.signal,
        body: JSON.stringify({
          prompt: userPrompt,
          model: selectedModel,
          history: messageHistory.slice(0, -1)
        })
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop(); // simpan fragmen terakhir

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data:')) continue;

          const jsonStr = trimmed.slice(5).trim();
          if (jsonStr === '[DONE]') break;

          try {
            const data = JSON.parse(jsonStr);

            if (data.candidates && data.candidates[0]?.content?.parts) {
              const textChunk = data.candidates[0].content.parts.map(p => p.text || '').join('');
              fullResponseText += textChunk;
              renderMarkdown(contentElem, fullResponseText);
              scrollToBottom();
            } else if (data.text) {
              fullResponseText += data.text;
              renderMarkdown(contentElem, fullResponseText);
              scrollToBottom();
            }
          } catch (e) {
            // Abaikan JSON incomplete chunk
          }
        }
      }

      if (fullResponseText) {
        messageHistory.push({ role: 'model', parts: [{ text: fullResponseText }] });
      }

    } catch (err) {
      if (err.name !== 'AbortError') {
        contentElem.innerHTML += `<p style="color: #ef4444;">⚠️ Terjadi kesalahan: ${escapeHtml(err.message)}</p>`;
      }
    } finally {
      isStreaming = false;
      streamIndicator.style.display = 'none';
      scrollToBottom();
    }
  }

  function renderMarkdown(element, text) {
    if (window.marked) {
      element.innerHTML = marked.parse(text);
    } else {
      element.textContent = text;
    }
  }

  function scrollToBottom() {
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
  }

  stopStreamBtn?.addEventListener('click', () => {
    if (abortController) {
      abortController.abort();
      isStreaming = false;
      streamIndicator.style.display = 'none';
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isStreaming) {
      abortController?.abort();
      isStreaming = false;
      streamIndicator.style.display = 'none';
    }
  });

  // Utilities
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function formatBytes(bytes, decimals = 1) {
    if (!bytes) return '0 B';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
  }
});
