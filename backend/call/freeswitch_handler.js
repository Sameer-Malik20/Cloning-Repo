const esl = require('modesl');
const WebSocket = require('ws');
const WhisperWrapper = require('../ai/whisper_wrapper');
const PiperWrapper = require('../ai/piper_wrapper');
const LLMWrapper = require('../ai/llm_wrapper');
const path = require('path');
const fs = require('fs');
const kb = require('../knowledge/techsolutions.json');
const CallMonitor = require('../utils/call_monitor');
const AudioStreamer = require('../utils/audio_streamer');
const { campaignManager, PhoneNumber, Appointment } = require('../campaign/manager'); // ADDED
const spacePath = path.join(__dirname, '../space').replace(/\\/g, '/');
const { sendDemoConfirmationEmail, sendTeamNotificationEmail, sendQuickInfoEmail } = require('../utils/email_templates');

const moment = require('moment-timezone');

class FreeSWITCHHandler {
    constructor() {
        this.whisper = new WhisperWrapper();
        global.whisperInstance = this.whisper;
        this.piper = new PiperWrapper();
        this.llm = new LLMWrapper();
        this.activeCalls = new Map();
        this.orchestrator = null;

        // SIP Provider Config (Easily switch to Telnyx later)
        // [TELNYX_UPDATE]: Jab Telnyx use karoge, to .env me DIAL_PROVIDER=telnyx set karna
        this.provider = {
            name: process.env.DIAL_PROVIDER || 'local', 
            sender: process.env.SENDER_ID || '9876543210', // [TELNYX_UPDATE]: Yahan Telnyx se liya hua number dalna hoga
            domain: process.env.SIP_DOMAIN || '100.87.88.37' // [TELNYX_UPDATE]: Telnyx provider ka SIP domain (e.g., sip.telnyx.com)
        };

        this.conn = new esl.Connection(
            process.env.FS_HOST || '127.0.0.1',
            8021,
            process.env.FS_PASSWORD || 'ClueCon',
            () => {
                console.log('[DEBUG] FreeSWITCH Connection Established');
                this.conn.subscribe(['CHANNEL_ANSWER', 'CHANNEL_HANGUP_COMPLETE', 'PLAYBACK_STOP']);
                setInterval(() => this.cleanupOldRecordings(), 60 * 60 * 1000); 
                this.cleanupOldRecordings();
            }
        );


        this.callTimeouts = new Map();
         // Removed CHANNEL_PROGRESS timeout as it was interfering with call stability.


         this.retryQueue = new Map(); // { leadId: { attempts: number, nextRetry: Date, reason: string } }\
         // Retry scheduler (har 5 minute mein check karega)
        setInterval(() => this.processRetryQueue(), 5 * 60 * 1000);
    
        this.conn.on('esl::event::CHANNEL_ANSWER::*', (ev) => this.handleCallStart(ev));
        
        this.conn.on('esl::event::CHANNEL_HANGUP_COMPLETE::*', async (ev) => {
            const id = ev.getHeader('Unique-ID');
            const cause = ev.getHeader('Hangup-Cause');
            console.log(`[HANGUP-EVENT] Call ${id} ended. Cause: ${cause}`);
            
            const callData = this.activeCalls.get(id);
            if (callData?.sttLoop) {
                clearInterval(callData.sttLoop);
            }
            if (callData) {
                callData.isTerminated = true;
            }
            let finalOutcome = 'COMPLETED';
            let newAppointmentId = null;

            if (callData && callData.history.length > 0) {
                // Poori conversation ko transcript mein convert karein
                const fullTranscript = callData.history.map(h => `${h.role}: ${h.content}`).join('\n');

                // Check if [BOOK_DEMO] tag exists in the last assistant message
                const lastAIDesign = [...callData.history].reverse().find(h => h.role === 'assistant' && h.content.includes('[BOOK_DEMO'));
            
                if (lastAIDesign) {
                    try {
                        const bookingMatch = lastAIDesign.content.match(/\[BOOK_DEMO: (.*?)\]/);
                        if (bookingMatch) {
                            const bookingData = JSON.parse(bookingMatch[1]);
                            const istTime = new Date(bookingData.ist_time);
                            const istMoment = moment(istTime).tz('Asia/Kolkata');
                            const istHour = istMoment.hour();
                            const dayOfWeek = istMoment.day(); // 0=Sun, 6=Sat
            
                            // ========================================
                            // ✅ VALIDATION 1: Business Hours (9 AM - 9 PM IST)
                            // ========================================
                            if (istHour < 9 || istHour >= 21) {
                                console.log(`[❌ REJECTED] ${istHour}:00 outside 9AM-9PM business hours`);
                                finalOutcome = 'BOOKING_REJECTED';
                                console.log(`[⚠️] Booking skipped due to invalid business hours`);
                            } 
                            // ========================================
                            // ✅ VALIDATION 2: Weekdays Only (Mon-Fri)
                            // ========================================
                            else if (dayOfWeek === 0 || dayOfWeek === 6) {
                                console.log(`[❌ REJECTED] Weekend booking attempted: ${istMoment.format('dddd')}`);
                                finalOutcome = 'BOOKING_REJECTED';
                                console.log(`[⚠️] Booking skipped due to weekend`);
                            }
                            // ========================================
                            // ✅ VALIDATION 3: Conflict Check (15-minute buffer)
                            // ========================================
                            else {
                                const bookedSlots = await campaignManager.getBookedSlots();
                                const hasConflict = bookedSlots.some(slot => {
                                    const diffMs = Math.abs(slot.istTime.getTime() - istTime.getTime());
                                    return diffMs < 15 * 60 * 1000; // 15 minutes in ms
                                });
            
                                if (hasConflict) {
                                    console.log(`[❌ REJECTED] Conflict with existing booking`);
                                    finalOutcome = 'BOOKING_REJECTED';
                                    console.log(`[⚠️] Booking skipped due to conflict`);
                                } 
                                // ========================================
                                // ✅ ALL VALIDATIONS PASSED → PROCEED WITH BOOKING
                                // ========================================
                                else {
                                    if (!callData.numberId) {
                                        console.log('[DEMO-BOOKING] Skipping booking for test/manual call without lead id');
                                        finalOutcome = 'DEMO_BOOKED';
                                    } else {
                                        const leadInfo = await campaignManager.getLeadEmail(callData.numberId);
                                        if (!leadInfo || !leadInfo.email) {
                                            console.log('[DEMO-BOOKING] Missing lead email, skipping booking/email flow');
                                            finalOutcome = 'BOOKING_REJECTED';
                                        } else {
                                            // Create dedicated Appointment record (CallLog ID will be added later)
                                            const newAppt = await campaignManager.createAppointment({
                                                leadId: callData.numberId,
                                                // callLogId: ... (Added after saving log)
                                                userTime: bookingData.user_time,
                                                istTime: istTime,
                                                timezone: bookingData.timezone || 'Asia/Kolkata',
                                                email: leadInfo.email,
                                                status: 'SCHEDULED',
                                                notes: `Auto-booked via AI call on ${new Date().toLocaleString()}`
                                            });
                                            newAppointmentId = newAppt._id;
                                            finalOutcome = 'DEMO_BOOKED';

                                            // Send professional confirmation email with calendar invite
                                            await sendDemoConfirmationEmail(
                                                leadInfo.email, 
                                                leadInfo.name, 
                                                bookingData.user_time,
                                                bookingData.ist_time,
                                                bookingData.timezone || 'Asia/Kolkata',
                                                callData.kb || kb
                                            );
                    
                                            // Notify team about new booking
                                            await sendTeamNotificationEmail({
                                                leadName: leadInfo.name,
                                                email: leadInfo.email,
                                                phone: (await PhoneNumber.findById(callData.numberId))?.number || 'N/A',
                                                userTime: bookingData.user_time,
                                                istTime: bookingData.ist_time,
                                                timezone: bookingData.timezone || 'Asia/Kolkata'
                                            });
                                            
                                            console.log(`[✅ DEMO-BOOKED] Appointment created for ${leadInfo.name}`);
                                        }
                                    }
                                }
                            }
                        }
                
                    } catch (err) {
                        console.error("[DEMO-BOOKING-ERROR]", err);
                    }
                }
                
                try {
                    // Fetch lead details for better reporting and logging
                    let leadInfo = { name: 'N/A', number: 'N/A' };
                    if (callData.numberId) {
                        try {
                            const lead = await PhoneNumber.findById(callData.numberId);
                            if (lead) {
                                leadInfo.name = lead.name;
                                leadInfo.number = lead.number;
                            }
                        } catch (dbErr) {
                            console.error("[REPORT-DB-FETCH-ERROR]", dbErr);
                        }
                    }

                    const report = await this.llm.generateCallReport(callData.history);
                    
                    // Trigger Self-Learning Loop
                    await this.llm.learnFromCall(callData.history);
                    
                    const reportContent = `
=========================================
      PRODUCTION CALL ANALYTICS
=========================================
REPORT ID   : ${id}
CUSTOMER    : ${leadInfo.name}
NUMBER      : ${leadInfo.number}
TIMESTAMP   : ${new Date().toLocaleString()}
-----------------------------------------
${report}
=========================================`;

                    console.log(reportContent);
                    fs.appendFileSync('call_reports.log', reportContent + '\n');

                    // Log to MongoDB if it's a campaign call
                    if (callData.numberId) {
                        const transcript = callData.history.map(h => `${h.role}: ${h.content}`).join('\n');
                        
                        // Unified Save CallLog with ALL required fields
                        const callLog = await campaignManager.saveCallLog(callData.numberId, {
                            call_id: id,
                            phone_number: leadInfo.number || 'UNKNOWN',
                            timezone: 'Asia/Kolkata', // Default to IST as per system context
                            transcript: transcript,
                            report: report, // Explicitly mapped
                            duration: (Date.now() - callData.startTime) / 1000,
                            outcome: finalOutcome,
                            callType: callData.isFollowUp ? 'FOLLOW_UP' : 'CAMPAIGN',
                            campaignId: callData.campaignId || null
                        });
                        
                        // If we created a new appointment, link the CallLog now
                        if (newAppointmentId) {
                            await Appointment.findByIdAndUpdate(newAppointmentId, { callLogId: callLog._id });
                        }

                            // If this is a follow-up call, update the appointment's callLogId
                        // so subsequent follow-ups can reference this interaction
                        if (callData.isFollowUp) {
                            try {
                                // Find the most recent appointment for this lead
                 
                                const appointment = await Appointment.findOne({
                                    leadId: callData.numberId
                                }).sort({ createdAt: -1 });
                                
                                if (appointment) {
                                    await Appointment.findByIdAndUpdate(appointment._id, {
                                        callLogId: callLog._id,
                                        notes: appointment.notes ? 
                                            `${appointment.notes}\n\nFollow-up call completed on ${new Date().toLocaleString()}` :
                                            `Follow-up call completed on ${new Date().toLocaleString()}`
                                    });
                                    console.log(`[FOLLOW-UP] Updated appointment ${appointment._id} with new call log ${callLog._id}`);
                                }
                            } catch (updateError) {
                                console.error("[FOLLOW-UP-UPDATE-ERROR]", updateError);
                            }
                        }
                    }
                    
                } catch (err) {
                    console.error("[REPORT-ERROR]", err);
                }
            }
            this.activeCalls.delete(id);
        });
    }

    setOrchestrator(orchestrator) {
        this.orchestrator = orchestrator;
        console.log('[SYSTEM] Orchestrator linked to FreeSWITCH Handler');
        
        // Listen for TTS complete from orchestrator to trigger listen loop
        this.orchestrator.on('tts_complete', (data) => {
            const { sessionId } = data;
            if (this.activeCalls.has(sessionId)) {
                console.log(`[TTS-CALLBACK] Finished for ${sessionId}. Starting Listen Loop.`);
                setTimeout(() => this.listenLoop(sessionId), 500);
            }
        });
    }
    
        
    cleanupOldRecordings() {
        const tempDir = process.env.TEMP_DIR;
        const now = Date.now();
        const oneHourAgo = now - (60 * 60 * 1000);

        if (!tempDir || !fs.existsSync(tempDir)) return;

        fs.readdir(tempDir, (err, files) => {
            if (err) return;
            
            files.forEach(file => {
                if (file.endsWith('.wav') && (file.startsWith('rec_') || file.startsWith('tts_'))) {
                    const filePath = path.join(tempDir, file);
                    fs.stat(filePath, (err, stats) => {
                        if (!err && stats.mtimeMs < oneHourAgo) {
                            fs.unlink(filePath, () => {});
                        }
                    });
                }
            });
        });
    }

    async apiCommand(command) {
        return new Promise((resolve) => {
            this.conn.api(command, (res) => {
                resolve((res && res.getBody && res.getBody()) || '');
            });
        });
    }

    async waitForAnsweredMedia(channelId, timeoutMs = 8000) {
        const started = Date.now();
        while (Date.now() - started < timeoutMs) {
            const endpointDisposition = await this.apiCommand(`uuid_getvar ${channelId} endpoint_disposition`);
            const sipTermStatus = await this.apiCommand(`uuid_getvar ${channelId} sip_term_status`);

            if (
                (endpointDisposition && endpointDisposition.toUpperCase().includes('ANSWER')) ||
                (sipTermStatus && sipTermStatus.includes('200'))
            ) {
                return true;
            }

            await new Promise((resolve) => setTimeout(resolve, 250));
        }

        return false;
    }

    handleCallStart(event) {
        const id = event.getHeader('Unique-ID');
        if (this.activeCalls.has(id)) return;

        // Custom Header se lead information nikaalein
        const numberId = event.getHeader('variable_lead_number_id');
        const campaignId = event.getHeader('variable_campaign_id');
        const kbFile = event.getHeader('variable_kb_file');
        const leadName = event.getHeader('variable_lead_name')?.replace(/_/g, ' ');
        const isFollowUp = event.getHeader('variable_is_follow_up') === 'true' || event.getHeader('is_follow_up') === 'true';
        console.log(`[FS-DEBUG] Detected isFollowUp: ${isFollowUp} (Header: ${event.getHeader('variable_is_follow_up')})`);
        
        let previousDiscussion = event.getHeader('variable_previous_discussion') || event.getHeader('previous_discussion') || '';
try {
    // Decode karna zaroori hai taaki LLM ko sahi text mile
    previousDiscussion = decodeURIComponent(previousDiscussion);
} catch (e) {
    console.log("[FS] Discussion decoding skipped or already clean");
}
        const previousAppointmentDate = event.getHeader('variable_previous_appointment_date') || event.getHeader('previous_appointment_date') || '';
        
        let callKb = kb; // Fallback to default
        if (kbFile) {
            try {
                const kbPath = path.join(__dirname, '../knowledge', kbFile);
                if (fs.existsSync(kbPath)) {
                    callKb = JSON.parse(fs.readFileSync(kbPath, 'utf8'));
                    console.log(`[SYSTEM] Loaded Dynamic KB: ${kbFile}`);
                }
            } catch (err) {
                console.error(`[KB-LOAD-ERROR] Failed to load ${kbFile}:`, err);
            }
        }

        this.activeCalls.set(id, { 
            history: [], 
            startTime: Date.now(),
            numberId: numberId,
            campaignId: campaignId,
            customerName: leadName,
            kb: callKb,
            isFollowUp: isFollowUp,
            previousDiscussion: previousDiscussion,
            previousAppointmentDate: previousAppointmentDate,
            isStreaming: false,
            isSpeaking: false,
            transcribeInFlight: false,
            aiTurnInFlight: false,
            lastPlaybackEndedAt: 0
        });

        // Clear the no-answer timeout if it exists
        if (this.callTimeouts.has(id)) {
            clearTimeout(this.callTimeouts.get(id));
            this.callTimeouts.delete(id);
            console.log(`[TIMEOUT-CLEARED] Call ${id} answered.`);
        }

        console.log(`\n[SYSTEM] New Call Detected: ${id} (LeadID: ${numberId || 'N/A'}, Campaign: ${campaignId || 'N/A'}, FollowUp: ${isFollowUp})`);
        // We don't call park again here because originate &park already handles it.
        this.onAnswer(id);

        // 🔴 START STT POLLING LOOP
const sttLoop = setInterval(async () => {
    const callData = this.activeCalls.get(id);
    if (!callData) return;
    if (callData.isTerminated) return;
    if (callData.transcribeInFlight) return;

    callData.transcribeInFlight = true;

    let text = '';
    try {
        text = await this.whisper.transcribeStreaming(id);
    } catch (err) {
        console.error('[STT-LOOP] Transcribe error:', err.message);
    } finally {
        const updatedCallData = this.activeCalls.get(id);
        if (updatedCallData) {
            updatedCallData.transcribeInFlight = false;
        }
    }

    if (text && text.trim().length > 0) {
        const activeCallData = this.activeCalls.get(id);
        if (!activeCallData) return;
        if (activeCallData.isTerminated) return;
        if (activeCallData.aiTurnInFlight) return;
        activeCallData.aiTurnInFlight = true;
        console.log("[USER SAID]:", text);
        try {
            activeCallData.history.push({ role: 'user', content: text });
            activeCallData.lastResponseTime = Date.now();

            const reply = await this.llm.generateResponse(
                text,
                activeCallData.kb || kb,
                activeCallData.history,
                activeCallData.phoneNumber || '+91'
            );
            activeCallData.history.push({ role: 'assistant', content: reply });

            await this.speak(id, reply);
        } catch (err) {
            console.error(`[AI-LOOP-ERROR] ${id}:`, err?.stack || err?.message || err);
        } finally {
            const latestCallData = this.activeCalls.get(id);
            if (latestCallData) {
                latestCallData.aiTurnInFlight = false;
            }
        }
    }
}, 900);
this.activeCalls.get(id).sttLoop = sttLoop;

    }

     // Retry queue process karna
    async processRetryQueue() {
        const now = new Date();
        
        for (const [leadId, retryData] of this.retryQueue.entries()) {
            if (retryData.nextRetry <= now) {
                console.log(`[RETRY-TRIGGER] Attempting retry for lead ${leadId} (Attempt: ${retryData.attempts})`);
                
                try {
                    const lead = await PhoneNumber.findById(leadId);
                    if (lead && lead.status === 'PENDING') {
                        await this.initiateCall(lead.number, leadId, {
                            previousDiscussion: `Previous call ${retryData.reason || 'failed'} on ${retryData.lastAttempt?.toLocaleString()}`,
                            previousAppointmentDate: retryData.lastAttempt?.toLocaleDateString()
                        });
                        
                        // Update retry data
                        retryData.attempts++;
                        retryData.lastAttempt = now;
                        
                        // Next retry timing decide karna
                        retryData.nextRetry = this.calculateNextRetry(retryData);
                        
                        // Agar 3 attempts ho gaye to remove from queue
                        if (retryData.attempts >= 3) {
                            console.log(`[RETRY-LIMIT] Max attempts reached for lead ${leadId}`);
                            this.retryQueue.delete(leadId);
                            await PhoneNumber.findByIdAndUpdate(leadId, { status: 'FAILED' });
                        }
                    } else {
                        this.retryQueue.delete(leadId);
                    }
                } catch (error) {
                    console.error(`[RETRY-ERROR] Failed to retry lead ${leadId}:`, error);
                }
            }
        }
    }
    
    // Next retry time calculate karna
    calculateNextRetry(retryData) {
        const now = new Date();
        
        // Attempts ke basis pe retry timing
        switch(retryData.attempts) {
            case 0: // First retry
                return new Date(now.getTime() + (30 * 60 * 1000)); // 30 minutes later
            case 1: // Second retry
                return new Date(now.getTime() + (3 * 60 * 60 * 1000)); // 3 hours later
            case 2: // Third retry
                const tomorrow = new Date(now);
                tomorrow.setDate(tomorrow.getDate() + 1);
                tomorrow.setHours(10, 0, 0, 0); // Next day 10 AM
                return tomorrow;
            default:
                return new Date(now.getTime() + (24 * 60 * 60 * 1000)); // Default 24 hours
        }
    }
    
    // Retry schedule karna
    async scheduleRetry(leadId, delayMinutes, reason) {
        const nextRetry = new Date(Date.now() + (delayMinutes * 60 * 1000));
        
        this.retryQueue.set(leadId, {
            attempts: 0,
            nextRetry,
            reason,
            lastAttempt: new Date()
        });
        
        console.log(`[RETRY-SCHEDULED] Lead ${leadId} will retry at ${nextRetry.toLocaleString()} (${delayMinutes} mins) - Reason: ${reason}`);
        
        // Database mein bhi update karein
        await PhoneNumber.findByIdAndUpdate(leadId, {
            status: 'RETRY_SCHEDULED',
            lastCallAt: new Date(),
            nextRetryTime: nextRetry
        });
        
        return nextRetry;
    }
    

// New method: Smart Hangup Decision
    async shouldHangup(transcript, callData) {
        const lowerTranscript = transcript.toLowerCase();
        
        // Hangup triggers
        const hangupPhrases = [
            'not interested', 'don\'t call', 'stop calling', 'remove me',
            'wrong number', 'fuck', 'bastard', 'idiot', 'stupid',
            'never call again', 'no thanks', 'not now', 'later',
            'voicemail', 'leave a message', 'machine'
        ];
        
        for (const phrase of hangupPhrases) {
            if (lowerTranscript.includes(phrase)) {
                return {
                    shouldHangup: true,
                    reason: phrase.includes('wrong') ? 'wrong_number' : 
                           phrase.includes('fuck') || phrase.includes('bastard') ? 'abusive' :
                           phrase.includes('voicemail') || phrase.includes('machine') ? 'voicemail' : 'not_interested'
                };
            }
        }
        
        // Check for long silence or no response
        if (callData.lastResponseTime && (Date.now() - callData.lastResponseTime > 15000)) {
            return { shouldHangup: true, reason: 'no_response' };
        }
        
        return { shouldHangup: false };
    }
    
    // Auto-hangup for voicemail detection
    async detectVoicemail(channelId) {
        const callData = this.activeCalls.get(channelId);
        if (!callData) return;
        
        // Check for voicemail patterns in transcript
        if (callData.history.length > 0) {
            const lastUserMessage = callData.history
                .filter(h => h.role === 'user')
                .pop()?.content || '';
            
            if (lastUserMessage.toLowerCase().includes('leave a message') || 
                lastUserMessage.toLowerCase().includes('after the tone')) {
                console.log(`[VOICEMAIL-DETECTED] Hanging up call ${channelId}`);
                console.log(`[HANGUP-LOG] Reason: Voicemail detected in transcript`);
                this.conn.execute('hangup', 'NORMAL_CLEARING', channelId);
                
                // Update database
                if (callData.numberId) {
                    campaignManager.updateNumberStatus(callData.numberId, 'VM');
                }
                return true;
            }
        }
        return false;
    }


    async onAnswer(channelId) {
        const callData = this.activeCalls.get(channelId);
        
        // 🚀 FIX: START RECORDING IMMEDIATELY (non-blocking)
        // This is critical to reduce latency and get real-time audio to VAD/STT
        setImmediate(async () => {
            try {
                console.log(`[PARALLEL-START] Starting streaming capture for ${channelId} immediately`);
                await this.listenLoopStreaming(channelId);
            } catch (error) {
                console.error(`[PARALLEL-ERROR] Streaming capture failed:`, error);
            }
        });

        // 🔊 SPEAK GREETING IN BACKGROUND (non-blocking parallel)
        // Use setImmediate to defer greeting generation/playback
        // This allows recording to start while greeting is being prepared
        setImmediate(async () => {
            try {
                const answered = await this.waitForAnsweredMedia(channelId, 8000);
                if (!answered) {
                    console.warn(`[GREETING-WAIT] Timed out waiting for answered media on ${channelId}; playing greeting anyway`);
                }

                // Check if this is a follow-up call
                if (callData?.isFollowUp) {
                    console.log(`[FOLLOW-UP] Using follow-up greeting for ${callData.customerName}`);
                    
                    try {
                        // Generate follow-up greeting using LLM
                        const followUpGreeting = await this.llm.generateFollowUpGreeting(
                            callData.previousDiscussion,
                            callData.previousAppointmentDate,
                            callData.customerName
                        );
                        
                        // Add greeting to history
                        callData.history.push({ role: 'assistant', content: followUpGreeting });
                        
                        // Speak the follow-up greeting
                        await this.speak(channelId, followUpGreeting);
                    } catch (error) {
                        console.error("[FOLLOW-UP-ERROR] Failed to generate follow-up greeting:", error);
                        // Fallback to standard greeting
                        const nameGreeting = callData?.customerName ? `Hi ${callData.customerName}, ` : "";
                        const configGreeting = callData?.kb?.conversational_intelligence?.boring_free_greeting || kb.conversational_intelligence.boring_free_greeting;
                        await this.speak(channelId, nameGreeting + configGreeting);
                    }
                } else {
                    // Standard greeting for regular calls
                    const nameGreeting = callData?.customerName ? `Hi ${callData.customerName}, ` : "";
                    const configGreeting = callData?.kb?.conversational_intelligence?.boring_free_greeting || kb.conversational_intelligence.boring_free_greeting;
                    await this.speak(channelId, nameGreeting + configGreeting);
                }
            } catch (error) {
                console.error(`[GREETING-ERROR] Failed to play greeting:`, error);
            }
        });
    }

    async initiateCall(number, numberId = null, followUpContext = null) {
        console.log(`[CAMPAIGN] Preparing call to: ${number}`);
        
        let campaignId = '';
        let kbFile = '';
        let leadName = '';
        
        try {
            if (numberId) {
                // Safety check: if numberId is an object by mistake, don't pass it to findById
                if (typeof numberId === 'object' && !mongoose.Types.ObjectId.isValid(numberId)) {
                    console.warn("[SYSTEM] Warning: numberId is an object, skipping DB fetch");
                } else {
                    const lead = await PhoneNumber.findById(numberId).populate('campaignId');
                    if (lead) {
                        leadName = lead.name || '';
                        if (lead.campaignId) {
                            campaignId = lead.campaignId._id.toString();
                            kbFile = lead.campaignId.knowledgeFile || '';
                        }
                    }
                }
            }
        } catch (e) {
            console.error("[CAMPAIGN-DB-ERROR]", e);
        }

        let dialString;
        
        /**
         * 🚨 TELNYX / REAL SIP INTEGRATION GUIDE 🚨
         * ------------------------------------------
         * If you have a Telnyx account or a professional SIP provider:
         * 
         * 1. Go to your .env file and set DIAL_PROVIDER=telnyx (or any key)
         * 2. Configure your Sofia Gateway in FreeSWITCH (conf/sip_profiles/external/telnyx.xml)
         * 3. Use the 'telnyx' block below to route calls through that gateway.
         * 
         * For generic providers (e.g. Twilio BYOC, Vonage), use:
         * dialString = `sofia/gateway/my_provider_name/${number}`;
         */
        if (this.provider.name === 'telnyx') {
            // [TELNYX_UPDATE]: Telnyx calls route karne ke liye ye block use hoga
            // Isse pehle FreeSWITCH me 'telnyx' gateway configure karna padega
            dialString = `sofia/gateway/telnyx/${number}`;
        } else {
            // DEFAULT: Local testing with MicroSIP/Linphone
            // [TELNYX_UPDATE]: Abhi ye use ho raha hai local calls ke liye
            dialString = `user/${number}@${this.provider.domain}`; 
        }

        // Headers array - empty values wale variables skip karein taaki FS crash na ho
        const varsArr = [
            `origination_caller_id_number=${this.provider.sender}`,
            `hangup_after_bridge=true`
        ];
        
        if (numberId) varsArr.push(`lead_number_id=${numberId}`);
        if (leadName) varsArr.push(`lead_name=${leadName.replace(/\s+/g, '_')}`);
        if (campaignId) varsArr.push(`campaign_id=${campaignId.toString()}`);
        if (kbFile) varsArr.push(`kb_file=${kbFile}`);
        
        // Add follow-up context if provided
       // Add follow-up context if provided
if (followUpContext) {
    varsArr.push(`is_follow_up=true`);
    if (followUpContext.previousDiscussion) {
        // Discussion ko saaf karein aur limit karein
        const sanitizedDiscussion = followUpContext.previousDiscussion
            .substring(0, 300) // 300 characters se zyada lamba na ho
            .replace(/[^a-zA-Z0-9 ]/g, ' ') // Sirf letters aur numbers rakhein
            .trim();
        varsArr.push(`previous_discussion=${encodeURIComponent(sanitizedDiscussion)}`);
    }
    if (followUpContext.previousAppointmentDate) {
        varsArr.push(`previous_appointment_date=${encodeURIComponent(followUpContext.previousAppointmentDate)}`);
    }
    console.log(`[FOLLOW-UP] Call initiated with sanitized context for lead ${numberId}`);
}

        const vars = varsArr.join(',');

        // ZAROORI: {} block aur dialstring ke beech bilkul space nahi hona chahiye
        // Fix FreeSWITCH command syntax - use proper originate format
        // The correct format is: originate {vars}destination application args
        // For dialing to a user, we should use: originate {vars}user/1001@domain &bridge
        const command = `originate {${vars}}${dialString} &park`;
        console.log(`[FS-EXECUTE] ${command}`);
        
        return new Promise((resolve, reject) => {
            if (!this.conn || !this.conn.connected()) {
                console.error("[FS-ERROR] Connection not ready");
                return reject("Connection lost");
            }
            
            // Use the api method with the full command
            // The correct format is: originate {vars}destination application args
            this.conn.api(command, (res) => {
                const body = res.getBody();
                console.log(`[FS-RESPONSE] ${body}`);
                
                // Check if the response indicates success
                if (body && body.includes('+OK')) {
                    resolve(body);
                } else {
                    console.error(`[FS-ERROR] Command failed: ${body}`);
                    reject(body);
                }
            });
        });
    }

async speak(channelId, text) {
    const callData = this.activeCalls.get(channelId);
    if (!callData) return;
    
    // ✅ File-based TTS playback (reliable)
    const crypto = require('crypto');
    const textHash = crypto.createHash('md5').update(text).digest('hex');
    const tempDir = process.env.TEMP_DIR || '/tmp';
    const outputPath = `${tempDir}/tts_${textHash}.wav`;
    
    try {
        // Generate TTS file
        if (!fs.existsSync(outputPath)) {
            await this.piper.synthesize(text, outputPath);
        }
        
        // Play via FreeSWITCH
        console.log(`[TTS-PLAYBACK] Playing: ${outputPath}`);
        callData.isSpeaking = true;
        this.conn.execute('playback', outputPath, channelId);
        
        // Wait for playback complete
        await new Promise(resolve => {
            let resolved = false;
            const finish = () => {
                if (resolved) return;
                resolved = true;
                this.conn.removeListener('esl::event::PLAYBACK_STOP::*', onStop);
                resolve();
            };
            const onStop = (event) => {
                if (event.getHeader('Unique-ID') === channelId) {
                    console.log(`[TTS-PLAYBACK] Complete for ${channelId}`);
                    finish();
                }
            };
            this.conn.on('esl::event::PLAYBACK_STOP::*', onStop);
            setTimeout(finish, 60000);
        });
        const updatedCallData = this.activeCalls.get(channelId);
        if (updatedCallData) {
            updatedCallData.isSpeaking = false;
            updatedCallData.lastPlaybackEndedAt = Date.now();
        }
        
    } catch (err) {
        const updatedCallData = this.activeCalls.get(channelId);
        if (updatedCallData) {
            updatedCallData.isSpeaking = false;
        }
        console.error(`[TTS-ERROR] ${err.message}`);
    }
}



// freeswitch_handler.js (Sirf listenLoop wala part update karein)
 // Path check karlein

// ============================================================================
// STREAMING LISTEN LOOP - Real-time STT with VAD (NEW)
// ============================================================================

async listenLoopStreaming(channelId) {
    const callData = this.activeCalls.get(channelId);
    if (!callData || callData.isStreaming) return;

    callData.isStreaming = true;
    const streamUrl = `ws://127.0.0.1:8080/${channelId}`;
    
    // mod_audio_stream command:
    const command = `uuid_audio_stream ${channelId} start ${streamUrl} mono 16k`;
    
    console.log(`[ULTRA-LOW-LATENCY] Starting mod_audio_stream: ${command}`);
    
    this.conn.api(command, (res) => {
        const body = res.getBody();
        console.log(`[STREAM-START] Response: ${body}`);
        if (body && body.includes('-ERR')) {
            callData.isStreaming = false;
        }
    });
}


async listenLoop(channelId) {
    // Delegate to streaming version
    return this.listenLoopStreaming(channelId);
}

    async sendQuickEmail(callData) {
        try {
            const leadInfo = await campaignManager.getLeadEmail(callData.numberId);
            if (!leadInfo || !leadInfo.email) {
                console.log(`[EMAIL-SKIP] No email found for lead ${callData.numberId}`);
                return;
            }

            console.log(`[EMAIL-TRIGGER] Sending quick info to ${leadInfo.email}`);
            await sendQuickInfoEmail(leadInfo.email, leadInfo.name, callData.kb || kb);
        } catch (err) {
            console.error("[QUICK-EMAIL-ERROR]", err);
        }
    }
}

module.exports = {
    FreeSWITCHHandler,
    instance: new FreeSWITCHHandler()
};
