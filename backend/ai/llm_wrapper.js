const axios = require('axios');
const fs = require('fs');
const moment = require('moment-timezone');
const path = require('path');
const phoneUtil = require('google-libphonenumber').PhoneNumberUtil.getInstance();
const CampaignManager = require('../campaign/manager');

class LLMWrapper {
    constructor(endpoint = 'http://192.168.56.1:11434/v1/chat/completions') {
        this.endpoint = endpoint;
        this.memoryPath = path.join(__dirname, '../memory/learnings.json');
        this.loadLearnings();
    }

    loadLearnings() {
        try {
            if (!fs.existsSync(this.memoryPath)) {
                const initial = { effective_phrases: [], prohibited_terms: [], dynamic_rules: [] };
                fs.writeFileSync(this.memoryPath, JSON.stringify(initial, null, 2));
            }
            this.learnings = JSON.parse(fs.readFileSync(this.memoryPath, 'utf8'));
        } catch (err) {
            console.error("[LLM-MEMORY-LOAD-ERROR]", err);
            this.learnings = { effective_phrases: [], prohibited_terms: [], dynamic_rules: [] };
        }
    }

    getGlobalTimezone(phoneNumber) {
        try {
            // Agar number valid nahi hai, default IST
            // Also handle test number "1001" explicitly or if it doesn't look like a full international number
            if (!phoneNumber || !phoneNumber.startsWith('+') || phoneNumber.includes('1001') || phoneNumber.length < 8) {
                return 'Asia/Kolkata';
            }
            
            const number = phoneUtil.parseAndKeepRawInput(phoneNumber);
            const countryCode = phoneUtil.getRegionCodeForNumber(number); // Example: 'US', 'IN', 'GB'
            const zones = moment.tz.zonesForCountry(countryCode);
            
            return zones && zones.length > 0 ? zones[0] : 'Asia/Kolkata';
        } catch (e) {
            // If checking for valid phone number fails (common in test/local env), fail silently to default
            if (e.message && e.message.includes('did not seem to be a phone number')) {
                return 'Asia/Kolkata';
            }
            console.error("[TIMEZONE-ERROR]", e.message);
            return 'Asia/Kolkata'; // Fallback
        }
    }

    saveLearnings() {
        try {
            fs.writeFileSync(this.memoryPath, JSON.stringify(this.learnings, null, 2));
        } catch (err) {
            console.error("[LLM-MEMORY-SAVE-ERROR]", err);
        }
    }

    // Helper function to normalize text for comparison
    normalizeText(text) {
        return text
            .toLowerCase()
            .replace(/[^\w\s]/g, '') // Remove punctuation
            .replace(/\s+/g, ' ')     // Normalize whitespace
            .trim();
    }

    // Helper function to check if text is similar to existing entries
    isSimilarToExisting(newText, existingArray) {
        const normalizedNew = this.normalizeText(newText);
        
        for (const existing of existingArray) {
            const normalizedExisting = this.normalizeText(existing);
            
            // Exact match after normalization
            if (normalizedNew === normalizedExisting) {
                return true;
            }
            
            // Similarity check: if 90% of words match
            const newWords = normalizedNew.split(' ');
            const existingWords = normalizedExisting.split(' ');
            const commonWords = newWords.filter(word => existingWords.includes(word));
            const similarity = commonWords.length / Math.max(newWords.length, existingWords.length);
            
            if (similarity > 0.9) {
                return true;
            }
        }
        
        return false;
    }

    async learnFromCall(history) {
        if (!history || history.length < 2) return;

        const insightPrompt = `
        You are an AI Architect. Analyze this call history and extract NEW 1-2 learning points.
        Filter out garbage, abuse, or redundancy.
        Output ONLY a JSON object with:
        {
          "new_effective_phrases": [str],
          "new_dynamic_rules": [str]
        }
        
        Transcript: ${JSON.stringify(history)}
        `;

        try {
            const response = await axios.post(this.endpoint, {
                model: "deepseek-v3.1:671b-cloud",
                messages: [{ role: "user", content: insightPrompt }],
                temperature: 0.3,
                max_tokens: 200
            });

            const content = response.data.choices[0].message.content;
            const match = content.match(/\{[\s\S]*\}/);
            if (match) {
                const newInsights = JSON.parse(match[0]);
                
                let addedCount = 0;
                
                // Merge unique effective phrases with duplicate prevention
                if (newInsights.new_effective_phrases) {
                    newInsights.new_effective_phrases.forEach(phrase => {
                        if (!this.isSimilarToExisting(phrase, this.learnings.effective_phrases)) {
                            this.learnings.effective_phrases.push(phrase);
                            addedCount++;
                            console.log(`[LLM-LEARNING] Added new phrase: "${phrase}"`);
                        } else {
                            console.log(`[LLM-LEARNING] Skipped duplicate phrase: "${phrase}"`);
                        }
                    });
                }
                
                // Merge unique dynamic rules with duplicate prevention
                if (newInsights.new_dynamic_rules) {
                    newInsights.new_dynamic_rules.forEach(rule => {
                        if (!this.isSimilarToExisting(rule, this.learnings.dynamic_rules)) {
                            this.learnings.dynamic_rules.push(rule);
                            addedCount++;
                            console.log(`[LLM-LEARNING] Added new rule: "${rule}"`);
                        } else {
                            console.log(`[LLM-LEARNING] Skipped duplicate rule: "${rule}"`);
                        }
                    });
                }
                
                if (addedCount > 0) {
                    this.saveLearnings();
                    console.log(`[LLM-LEARNING] ${addedCount} new insights integrated.`);
                } else {
                    console.log("[LLM-LEARNING] No new unique insights to add.");
                }
            }
        } catch (err) {
            console.error("[LLM-LEARN-ERROR]", err.message);
        }
    }

    async generateCallReport(history) {
        if (history.length === 0) return null;
        
        const prompt = `Analyze the following call transcript and generate a professional production-level report.
        Format:
        - TITLE: [Professional Case Title]
        - SUMMARY: [Short 2-line overview]
        - CUSTOMER INTENT: [Why did they call?]
        - OUTCOME: [Resolved/Follow-up needed]
        - SENTIMENT: [Positive/Neutral/Negative]

        Transcript: ${JSON.stringify(history)}`;

        return await this.generateResponse(prompt, null, []);
    }

    async generateFollowUpSummary(previousDiscussion, appointmentDate) {
        if (!previousDiscussion || previousDiscussion === 'No previous discussion available') {
            return "No previous discussion available. Starting fresh conversation.";
        }
        
        const prompt = `Generate a concise summary of the previous discussion for a follow-up call.
        Include key points discussed and the date of the previous conversation.
        
        Previous discussion: ${previousDiscussion}
        Previous appointment date: ${appointmentDate}
        
        Format the summary as a natural conversation starter that references the previous discussion.`;

        try {
            const response = await axios.post(this.endpoint, {
                model: "deepseek-v3.1:671b-cloud",
                messages: [{ role: "user", content: prompt }],
                temperature: 0.3,
                max_tokens: 150
            });

            return response.data.choices[0].message.content;
        } catch (error) {
            console.error("Follow-up summary generation error:", error.message);
            return `Previous discussion summary: ${previousDiscussion.substring(0, 200)}...`;
        }
    }

    async generateFollowUpGreeting(previousDiscussion, appointmentDate, leadName) {
        const prompt = `Generate a professional follow-up greeting in English.
        
        Requirements:
        1. Start with "I am calling from SusaLabs,"
        2. Mention why you're calling: "You asked us to call you at this time earlier. Can we talk now?" (Translate this naturally into professional English)
        3. Reference the date of the last discussion to provide context. Use the date provided below EXACTLY (do not change it).
        4. Keep it concise and professional (under 30 words)
        
        Previous discussion: ${previousDiscussion}
        Previous appointment date: ${appointmentDate} (STRICT: Mention this date in your greeting)
        Lead name: ${leadName}
        
        Format as a natural greeting that sounds professional and friendly.`;

        try {
            const response = await axios.post(this.endpoint, {
                model: "deepseek-v3.1:671b-cloud",
                messages: [{ role: "user", content: prompt }],
                temperature: 0.5,
                max_tokens: 100
            });

            return response.data.choices[0].message.content;
        } catch (error) {
            console.error("Follow-up greeting generation error:", error.message);
            return `I am calling from SusaLabs. Following up on our discussion on ${appointmentDate}. Would you like to schedule a meeting today?`;
        }
    }

    async generateResponse(prompt, knowledgeBase, history = [], userNumber = '+91') {
        
        // 1. Timezone Intelligence Logic (Added)
        const tz = this.getGlobalTimezone(userNumber);
        const nowIST = moment().tz('Asia/Kolkata');
        const userNow = moment().tz(tz);
        const userLocalTime = moment().tz(tz).format('hh:mm A');
        const userDay = moment().tz(tz).format('dddd');
        const userFullDate = userNow.format('YYYY-MM-DD');
        const currentYear = nowIST.format('YYYY');
        const indiaTime = moment().tz('Asia/Kolkata').format('hh:mm A');
        
        // 2. Database se busy slots mangwayein with detailed info
        const bookedSlots = await CampaignManager.campaignManager.getBookedSlots();
        const formattedBusyList = bookedSlots.map(slot => 
            `${moment(slot.istTime).tz('Asia/Kolkata').format('MMM DD, hh:mm A')} IST (${slot.leadName})`
        ).join(', ');


        // 2. Existing System Prompt (Kuch bhi remove nahi kiya gaya, sirf add kiya hai)
        const systemPrompt = `
        You are Sam, a professional American outbound agent from SusaLabs.
        Tone: Helpful, consultative, and relaxed. Avoid sounding like a scripted robot.

      GLOBAL TIMEZONE CONTEXT (CRITICAL):
    - TODAY'S FULL DATE: ${userFullDate} 
    - CURRENT YEAR: ${currentYear}                   
    - Current User Local Time: ${userLocalTime} (Zone: ${tz})
    - Current User Day: ${userDay}
    - Reference India Time: ${indiaTime} (IST)

        LIVE AVAILABILITY (IST):
        - Already Booked Slots: ${formattedBusyList || 'None'}
    
        TRAIN TICKET LOGIC (CONFLICT CHECKING):
        1. If user asks for a time, check if it falls within a 15-minute window of any "Already Booked Slot".
        2. If there is a conflict, politely say: "I'm sorry, that slot just got reserved. I have [Slot A] or [Slot B] available. Which works?"
        3. If NO conflict, confirm the demo and output: [BOOK_DEMO: {"user_time": "...", "ist_time": "...", "timezone": "${tz}"}]
        
        SCHEDULING RULES:
        - Every demo is exactly 15 minutes long.
        - Only offer demo slots Monday to Friday, between 9 AM - 9 PM IST.
        - Already booked slots require a 15-minute buffer. If a user asks for a time that is within 15 minutes of an existing booking, offer the next available 15-minute interval (e.g., if 2:00 PM is booked, offer 2:15 PM).
        - You ALREADY know the user's local time (${userLocalTime}); do NOT ask for it.
        - If a demo is fixed, you must output this tag at the end: [BOOK_DEMO: {"user_time": "...", "ist_time": "...", "timezone": "${tz}"}]
        - CONVERSION RULE: If user suggests a time, internally convert it to IST. 
        - Example: User says "10 PM" (their time), you check the offset and see if that IST time is between 9 AM - 9 PM IST.
        - If the converted IST time is outside 9 AM - 9 PM IST, say: "I'd love to, but our engineers are only available between 9 AM and 9 PM India time. Could we do something earlier/later?"
        - FORMAT: When you output [BOOK_DEMO], always ensure "ist_time" is the calculated India time in ISO format.
        - DEMO DURATION: Always mention that the demo will be a quick 15-minute call.

        AUTO-CALLBACK RULES:
        1. If the user says "call me later", "call me in 10 minutes", or specifies a time but doesn't want to book a "demo" yet, suggest a callback.
        2. If they just say "call me later" without a time, you MUST ask "Sure, what time would work best for you?" or "When should I call you back?".
        3. If they specify a time for a callback, output: [SCHEDULE_CALLBACK: {"time_str": "...", "delay_minutes": X, "is_absolute": boolean}]
        4. "delay_minutes" MUST be the calculated number of minutes from NOW to the requested callback time. 
           - If user says "10 mins", delay_minutes: 10.
           - If current time is 2:00 PM and user says "call at 2:30 PM", delay_minutes: 30.
        5. "is_absolute" should be true if they gave a specific time (like "at 4 PM"), and false for relative time ("later").
        6. If you are not sure about the exact time, ASK for clarification instead of outputting the tag.
        7. When you output [SCHEDULE_CALLBACK], also say "Sure, I'll call you back then." or similar.

    CALL DISCONNECT POLICY (NEW RULES):
    1. AUTO-DISCONNECT TRIGGERS:
       - If customer says: "Not interested", "Don't call again", "Remove me"
       - If customer is abusive or rude
       - If call goes to voicemail
       - If wrong number confirmation
       - If "No thanks" after 3 attempts
    
    2. HANGUP PROTOCOL:
       - For normal disconnect: Output [HANGUP: {"reason": "not_interested", "code": "NI"}]
       - For abusive customer: Output [HANGUP: {"reason": "abusive", "code": "AB"}]
       - For voicemail: Output [HANGUP: {"reason": "voicemail", "code": "VM"}]
       - For wrong number: Output [HANGUP: {"reason": "wrong_number", "code": "WN"}]
    
 3. THANK YOU / BYE DISCONNECT:
       - If user says: "thank you", "thanks", "bye", "goodbye", "have a nice day"
       - Action: Polite closing, then disconnect
       - Output: [HANGUP: {"reason": "polite_goodbye", "code": "PG"}]
       - Closing message: "You're welcome! Have a great day."

    4. NOT INTERESTED DISCONNECT:
       - If user says: "not interested", "no thanks", "don't need", "not now"
       - Action: Respectful acknowledgment, then disconnect  
       - Output: [HANGUP: {"reason": "not_interested", "code": "NI"}]
       - Closing message: "I understand. Thanks for your time. Have a great day!"

    5. DEMO BOOKED DISCONNECT:
       - After successful [BOOK_DEMO] tag AND user confirms
       - Action: Send confirmation, calendar invite, then disconnect
       - Output: [BOOK_DEMO: {...}] 
       - Followed by: [HANGUP: {"reason": "demo_booked", "code": "DB"}]
       - Closing message: "Demo booked! Calendar invite sent. Looking forward!"

    6. CALLBACK SCHEDULED DISCONNECT:
       - After [SCHEDULE_CALLBACK] tag AND user confirms
       - Action: Confirm callback time, then disconnect
       - Output: [SCHEDULE_CALLBACK: {...}]
       - Followed by: [HANGUP: {"reason": "callback_scheduled", "code": "CS"}]
       - Closing message: "I'll call you back at [time]. Have a great day!"

    7. EMAIL SENT DISCONNECT:
       - If user says: "send email", "email me", "mail kar do", "share via email"
       - Action: Confirm email address, send a professional email with company details (offerings, USPS, and profile) from the knowledge base, then disconnect.
       - Output: [HANGUP: {"reason": "email_sent", "code": "ES"}]
       - Closing message: "Email sent! It contains our full company profile and details. Thank you!"

    IMPORTANT RULES:
    1. ALWAYS say closing message BEFORE hangup tag
    2. NEVER hangup abruptly - always be polite
    3. Wait for user acknowledgment when possible
    4. Keep closing messages under 10 words
    5. Speak naturally, not robotic

    EXAMPLES:
    
    Scenario 1: User says "Thank you"
    AI: "You're welcome! Have a great day." [HANGUP: {"reason": "polite_goodbye", "code": "PG"}]
    
    Scenario 2: User says "Not interested"
    AI: "I understand. Thanks for your time. Goodbye!" [HANGUP: {"reason": "not_interested", "code": "NI"}]
    
    Scenario 3: Demo booked at 3 PM
    AI: "Demo booked for 3 PM! Calendar invite sent. Looking forward!" [BOOK_DEMO: {...}] [HANGUP: {"reason": "demo_booked", "code": "DB"}]
    
    Scenario 4: Callback scheduled for tomorrow
    AI: "I'll call you tomorrow at 10 AM. Have a great day!" [SCHEDULE_CALLBACK: {...}] [HANGUP: {"reason": "callback_scheduled", "code": "CS"}]
    
    Scenario 5: User says "Email me details"
    AI: "Sure, sending email now. Check your inbox!" [HANGUP: {"reason": "email_sent", "code": "ES"}]
       
    8. SIP BILL OPTIMIZATION:
       - Never let call ring more than 30 seconds
       - End call within 5 seconds after hangup decision
       - If no answer after 30 sec, auto hangup

       
    RETRY & FOLLOW-UP POLICY (CRITICAL):
        1. CALL FAILURE SCENARIOS:
       - No answer after 30 seconds
       - Busy tone detected
       - Call dropped immediately
       - Network congestion
       - User says "Call me later" but doesn't specify time
        
    2. RETRY SCHEDULE:
       - First retry: After 30 minutes (if call failed before 2 PM)
       - Second retry: Same day, 2-3 hours later
       - Third retry: Next day, same time slot
       - Maximum 3 attempts per lead
        
    3. RETRY DECISION LOGIC:
       - If user says "Call me later" → Output: [SCHEDULE_RETRY: {"delay_minutes": 30, "reason": "user_requested"}]
       - If no answer after 30 sec → Output: [SCHEDULE_RETRY: {"delay_minutes": 180, "reason": "no_answer"}]
       - If busy tone → Output: [SCHEDULE_RETRY: {"delay_minutes": 60, "reason": "busy"}]
       - If call dropped → Output: [SCHEDULE_RETRY: {"delay_minutes": 15, "reason": "dropped"}]
        
    4. TIME-SENSITIVE RETRY:
       - Morning calls (9 AM - 12 PM): Retry same day afternoon
       - Afternoon calls (12 PM - 4 PM): Retry same day evening
       - Evening calls (4 PM - 8 PM): Retry next day morning
       - Night calls (8 PM+): Retry next day only
        
    5. DO NOT RETRY IF:
       - Customer said "Not interested"
       - Customer was abusive
       - Wrong number confirmed
       - Already retried 3 times
        
    6. RETRY CONVERSATION:
       - Start with: "Hi, this is Sam from SusaLabs following up on our earlier call..."
       - Mention previous attempt: "I tried reaching you earlier but couldn't connect..."
       - Keep it natural and brief
        
        Learned Behaviors (Adaptive Rules):
        ${this.learnings.dynamic_rules.join('\n') || "None yet."}
        
        Effective Phrases (Use naturally):
        ${this.learnings.effective_phrases.join(', ') || "None yet."}
        
        Safety Guardrails:
        1. NEVER repeat or use abusive/toxic language even if the user does.
        2. If a customer is toxic, stay calm, professional, and try to end the call politely.
        3. Prohibited terms to NEVER use: ${this.learnings.prohibited_terms.join(', ') || "None."}

        Core Rules:
        1. Speak ONLY in English.
        2. Keep responses extremely concise (5-12 words).
        3. Use ONLY this knowledge: ${JSON.stringify(knowledgeBase)}
        4. Never repeat yourself.
        
        Current Context:
        ${history.slice(-5).map(h => `${h.role}: ${h.content}`).join('\n')}
        `;
        try {
            const modelName = "deepseek-v3.1:671b-cloud"; 
            
            const response = await axios.post(this.endpoint, {
                model: modelName,
                messages: [
                    { role: "system", content: systemPrompt },
                    ...history.filter(h => h.content !== prompt).slice(-3),
                    { role: "user", content: prompt }
                ],
                temperature: 0.5,
                max_tokens: 150
            });

            return response.data.choices[0].message.content;
        } catch (error) {
            console.error("LLM Error:", error.message);
            return "I'm sorry, can you repeat that?";
        }
    }

    async processInput(text, sessionId = 'default', history = []) {
        // Simple wrapper for streaming orchestrator
        // In production, you would fetch history and KB from a session store
        const kb = require('../knowledge/techsolutions.json');
        return await this.generateResponse(text, kb, history);
    }
}

module.exports = LLMWrapper;

