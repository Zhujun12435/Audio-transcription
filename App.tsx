
import React, { useState, useRef, useCallback } from 'react';
import { GoogleGenAI, LiveSession, LiveServerMessage, Modality } from "@google/genai";
import { MicIcon } from './components/icons/MicIcon';
import { StopIcon } from './components/icons/StopIcon';
import { UploadIcon } from './components/icons/UploadIcon';
import { ExportIcon } from './components/icons/ExportIcon';
import { createBlob, decode, decodeAudioData, Blob } from './utils/audio';

type Status = 'IDLE' | 'CONNECTING' | 'RECORDING' | 'STOPPING' | 'ERROR';
type Mode = 'live' | 'file';
type UserTurnSegment = { speaker: string; text: string };

const STATUS_MESSAGES: Record<Status, string> = {
  IDLE: 'Click the button to start the conversation',
  CONNECTING: 'Connecting to Gemini...',
  RECORDING: 'Listening... Speak now.',
  STOPPING: 'Stopping session...',
  ERROR: 'An error occurred. Please try again.',
};

type Transcription = {
  speaker: 'user' | 'model';
  text: string;
};

const LANGUAGES = [
  { code: 'en-US', name: 'English (US)', flag: '🇺🇸' },
  { code: 'en-GB', name: 'English (UK)', flag: '🇬🇧' },
  { code: 'es-ES', name: 'Spanish (Spain)', flag: '🇪🇸' },
  { code: 'fr-FR', name: 'French (France)', flag: '🇫🇷' },
  { code: 'de-DE', name: 'German (Germany)', flag: '🇩🇪' },
  { code: 'it-IT', name: 'Italian (Italy)', flag: '🇮🇹' },
  { code: 'ja-JP', name: 'Japanese', flag: '🇯🇵' },
  { code: 'ko-KR', name: 'Korean', flag: '🇰🇷' },
  { code: 'pt-BR', name: 'Portuguese (Brazil)', flag: '🇧🇷' },
  { code: 'ru-RU', name: 'Russian', flag: '🇷🇺' },
  { code: 'zh-CN', name: 'Chinese (Mandarin)', flag: '🇨🇳' },
];

const App: React.FC = () => {
  // Global state
  const [mode, setMode] = useState<Mode>('live');
  const [transcriptionLanguage, setTranscriptionLanguage] = useState('en-US');
  const [translationLanguage, setTranslationLanguage] = useState('es-ES');
  const [translatedText, setTranslatedText] = useState('');
  const [isTranslating, setIsTranslating] = useState(false);
  const [translationError, setTranslationError] = useState<string | null>(null);

  // Live conversation state
  const [status, setStatus] = useState<Status>('IDLE');
  const [transcriptionHistory, setTranscriptionHistory] = useState<Transcription[]>([]);
  const [currentUserTurn, setCurrentUserTurn] = useState<UserTurnSegment[]>([]);
  const [error, setError] = useState<string | null>(null);
  
  const sessionPromise = useRef<Promise<LiveSession> | null>(null);
  const currentOutputTranscription = useRef<string>('');
  const mediaStream = useRef<MediaStream | null>(null);
  const audioContext = useRef<AudioContext | null>(null);
  const outputAudioContext = useRef<AudioContext | null>(null);
  const nextStartTime = useRef(0);
  const audioSources = useRef(new Set<AudioBufferSourceNode>());
  const scriptProcessor = useRef<ScriptProcessorNode | null>(null);
  const mediaStreamSource = useRef<MediaStreamAudioSourceNode | null>(null);

  // File transcription state
  const [file, setFile] = useState<File | null>(null);
  const [fileTranscription, setFileTranscription] = useState<string>('');
  const [isFileTranscribing, setIsFileTranscribing] = useState<boolean>(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const stopRecordingResources = useCallback(() => {
    mediaStream.current?.getTracks().forEach((track) => track.stop());
    mediaStream.current = null;
    
    if (scriptProcessor.current && mediaStreamSource.current) {
        mediaStreamSource.current.disconnect(scriptProcessor.current);
        scriptProcessor.current.disconnect();
    }
    scriptProcessor.current = null;
    mediaStreamSource.current = null;
    
    audioContext.current?.close().catch(console.error);
    audioContext.current = null;

    for (const source of audioSources.current.values()) {
        source.stop();
    }
    audioSources.current.clear();
    outputAudioContext.current?.close().catch(console.error);
    outputAudioContext.current = null;
    nextStartTime.current = 0;

    currentOutputTranscription.current = '';
    setCurrentUserTurn([]);
  }, []);

  const startTranscription = useCallback(async () => {
    setStatus('CONNECTING');
    setError(null);
    setTranscriptionHistory([]);
    setCurrentUserTurn([]);
    setTranslatedText('');
    setTranslationError(null);

    try {
      if (!process.env.API_KEY) {
        throw new Error("API_KEY environment variable not set");
      }
      
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStream.current = stream;

      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
      
      const selectedLanguageName = LANGUAGES.find(l => l.code === transcriptionLanguage)?.name || 'English';

      sessionPromise.current = ai.live.connect({
        model: 'gemini-2.5-flash-native-audio-preview-09-2025',
        callbacks: {
          onopen: () => {
            setStatus('RECORDING');
            audioContext.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
            outputAudioContext.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 24000 });
            mediaStreamSource.current = audioContext.current.createMediaStreamSource(stream);
            scriptProcessor.current = audioContext.current.createScriptProcessor(4096, 1, 1);
            
            scriptProcessor.current.onaudioprocess = (audioProcessingEvent) => {
              const inputData = audioProcessingEvent.inputBuffer.getChannelData(0);
              const pcmBlob: Blob = createBlob(inputData);
              sessionPromise.current?.then((session) => {
                session.sendRealtimeInput({ media: pcmBlob });
              });
            };

            mediaStreamSource.current.connect(scriptProcessor.current);
            scriptProcessor.current.connect(audioContext.current.destination);
          },
          onmessage: async (message: LiveServerMessage) => {
            if (message.serverContent?.inputTranscription) {
              const { text, speakerLabel } = message.serverContent.inputTranscription;
              const speaker = `Speaker ${speakerLabel || 'A'}`;
              
              setCurrentUserTurn(prev => {
                const lastSegment = prev[prev.length - 1];
                if (lastSegment && lastSegment.speaker === speaker) {
                  return [...prev.slice(0, -1), { ...lastSegment, text: lastSegment.text + text }];
                } else {
                  return [...prev, { speaker, text }];
                }
              });
            }
            if (message.serverContent?.outputTranscription) {
              const text = message.serverContent.outputTranscription.text;
              currentOutputTranscription.current += text;
            }
            if (message.serverContent?.turnComplete) {
              const fullInputTranscription = currentUserTurn.map(s => `${s.speaker}: ${s.text}`).join('\n').trim();
              if (fullInputTranscription) {
                setTranscriptionHistory(prev => [...prev, { speaker: 'user', text: fullInputTranscription }]);
              }
              setCurrentUserTurn([]);

              const fullOutputTranscription = currentOutputTranscription.current.trim();
              if (fullOutputTranscription) {
                setTranscriptionHistory(prev => [...prev, { speaker: 'model', text: fullOutputTranscription }]);
              }
              currentOutputTranscription.current = '';
            }

            const base64EncodedAudioString = message.serverContent?.modelTurn?.parts[0]?.inlineData.data;
            if (base64EncodedAudioString && outputAudioContext.current) {
                const oac = outputAudioContext.current;
                nextStartTime.current = Math.max(
                    nextStartTime.current,
                    oac.currentTime,
                );
                const audioBuffer = await decodeAudioData(
                    decode(base64EncodedAudioString),
                    oac,
                    24000,
                    1,
                );
                const source = oac.createBufferSource();
                source.buffer = audioBuffer;
                source.connect(oac.destination);
                source.addEventListener('ended', () => {
                    audioSources.current.delete(source);
                });

                source.start(nextStartTime.current);
                nextStartTime.current = nextStartTime.current + audioBuffer.duration;
                audioSources.current.add(source);
            }

            const interrupted = message.serverContent?.interrupted;
            if (interrupted) {
                for (const source of audioSources.current.values()) {
                    source.stop();
                    audioSources.current.delete(source);
                }
                nextStartTime.current = 0;
            }
          },
          onerror: (e: ErrorEvent) => {
            console.error('Gemini session error:', e);
            setError(`Session error: ${e.message}`);
            setStatus('ERROR');
            stopRecordingResources();
          },
          onclose: () => {
            setStatus('IDLE');
            stopRecordingResources();
          },
        },
        config: {
          responseModalities: [Modality.AUDIO], 
          inputAudioTranscription: { enableSpeakerId: true },
          outputAudioTranscription: {},
          systemInstruction: `You are a live transcriber. The user will be speaking in ${selectedLanguageName}. Transcribe their speech accurately and identify different speakers.`,
        },
      });

    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Unknown error';
      console.error('Failed to start transcription:', errorMessage);
      setError(`Failed to start: ${errorMessage}`);
      setStatus('ERROR');
      stopRecordingResources();
    }
  }, [stopRecordingResources, transcriptionLanguage]);

  const stopTranscription = useCallback(async () => {
    setStatus('STOPPING');
    if (sessionPromise.current) {
      try {
        const session = await sessionPromise.current;
        session.close();
      } catch (e) {
        console.error("Error closing session:", e);
      } finally {
        sessionPromise.current = null;
        stopRecordingResources();
        setStatus('IDLE');
      }
    } else {
        stopRecordingResources();
        setStatus('IDLE');
    }
  }, [stopRecordingResources]);
  
  const handleToggleRecording = () => {
    if (status === 'RECORDING' || status === 'CONNECTING') {
      stopTranscription();
    } else {
      startTranscription();
    }
  };

  const fileToBase64 = (file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.readAsDataURL(file);
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = (error) => reject(error);
    });
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      setFile(e.target.files[0]);
      setFileError(null);
      setFileTranscription('');
      setTranslatedText('');
      setTranslationError(null);
    }
  };

  const handleTranscribeFile = async () => {
    if (!file) return;

    setIsFileTranscribing(true);
    setFileError(null);
    setFileTranscription('');
    setTranslatedText('');
    setTranslationError(null);

    try {
      if (!process.env.API_KEY) {
        throw new Error("API_KEY environment variable not set");
      }

      const base64Audio = await fileToBase64(file);
      const audioPart = {
        inlineData: {
          mimeType: file.type,
          data: base64Audio.split(',')[1],
        },
      };

      const selectedLanguageName = LANGUAGES.find(l => l.code === transcriptionLanguage)?.name || 'English';
      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: {
          parts: [
            audioPart,
            { text: `Transcribe this audio. The language is ${selectedLanguageName}. If there are multiple speakers, identify and label each speaker (e.g., Speaker A, Speaker B).` }
          ],
        },
      });

      setFileTranscription(response.text);

    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Unknown error';
      console.error('File transcription error:', errorMessage);
      setFileError(`Transcription failed: ${errorMessage}`);
    } finally {
      setIsFileTranscribing(false);
    }
  };
  
  const exportTextAsFile = (content: string, filename: string) => {
    if (!content) return;
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleExportTranscription = () => {
    const textToExport = mode === 'live'
      ? transcriptionHistory.map(entry => `${entry.speaker === 'user' ? 'Speakers' : 'Gemini'}: ${entry.text}`).join('\n\n')
      : fileTranscription;
    exportTextAsFile(textToExport, `transcription-${Date.now()}.txt`);
  };

  const handleExportTranslation = () => {
    exportTextAsFile(translatedText, `translation-${Date.now()}.txt`);
  };

  const handleTranslate = async () => {
    const textToTranslate = mode === 'live'
      ? transcriptionHistory.map(entry => `${entry.speaker === 'user' ? 'Speakers' : 'Gemini'}: ${entry.text}`).join('\n')
      : fileTranscription;

    if (!textToTranslate.trim()) {
      setTranslationError("Nothing to translate.");
      return;
    }

    setIsTranslating(true);
    setTranslatedText('');
    setTranslationError(null);

    try {
      if (!process.env.API_KEY) {
        throw new Error("API_KEY environment variable not set");
      }
      
      const targetLanguageName = LANGUAGES.find(l => l.code === translationLanguage)?.name || 'Spanish';
      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: `Translate the following conversation to ${targetLanguageName}:\n\n${textToTranslate}`,
      });

      setTranslatedText(response.text);

    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Unknown error';
      console.error('Translation error:', errorMessage);
      setTranslationError(`Translation failed: ${errorMessage}`);
    } finally {
      setIsTranslating(false);
    }
  };
  
  const isRecording = status === 'RECORDING' || status === 'CONNECTING';

  const switchMode = (newMode: Mode) => {
    setMode(newMode);
    setTranslatedText('');
    setTranslationError(null);
    
    if (newMode !== 'file') {
      setFile(null);
      setFileTranscription('');
      setFileError(null);
    }
    
    if (newMode !== 'live' && isRecording) {
      stopTranscription();
    }
    if (newMode !== 'live') {
        setTranscriptionHistory([]);
        setCurrentUserTurn([]);
        setError(null);
    }
  };

  const LanguageSelector = ({ selectedLanguage, onChange, id, label }: { selectedLanguage: string, onChange: (e: React.ChangeEvent<HTMLSelectElement>) => void, id: string, label: string }) => (
    <div>
      <label htmlFor={id} className="block mb-2 text-sm font-medium text-gray-300">{label}</label>
      <div className="relative">
        <select
          id={id}
          value={selectedLanguage}
          onChange={onChange}
          className="bg-gray-700 border border-gray-600 text-white text-md rounded-lg focus:ring-blue-500 focus:border-blue-500 block w-full p-2.5 appearance-none pr-10"
          aria-label={label}
        >
          {LANGUAGES.map((lang) => (
            <option key={lang.code} value={lang.code}>
              {lang.flag} {lang.name}
            </option>
          ))}
        </select>
        <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center px-2 text-gray-400">
          <svg className="fill-current h-4 w-4" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path d="M9.293 12.95l.707.707L15.657 8l-1.414-1.414L10 10.828 5.757 6.586 4.343 8z"/></svg>
        </div>
      </div>
    </div>
  );

  const TranslationSection = ({ hasContent }: { hasContent: boolean }) => (
    <div className="w-full mt-4">
      {hasContent && (
      <div className="flex flex-col gap-4">
          <button
              onClick={handleExportTranscription}
              className="w-full flex items-center justify-center px-4 py-2 bg-gray-600 text-white font-semibold rounded-lg shadow-md hover:bg-gray-700 disabled:bg-gray-500 disabled:cursor-not-allowed transition-all duration-300 focus:outline-none focus:ring-4 focus:ring-gray-500 focus:ring-opacity-50"
          >
              <ExportIcon />
              Export Transcription
          </button>
          <div className="w-full bg-gray-800 rounded-lg p-4 border border-gray-700">
              <h3 className="text-lg font-semibold mb-3">Translate Transcription</h3>
              <div className="flex flex-col sm:flex-row items-center gap-4 mb-4">
                  <div className="flex-grow w-full sm:w-auto">
                      <LanguageSelector id="translation-lang-live" label="Translate to" selectedLanguage={translationLanguage} onChange={(e) => setTranslationLanguage(e.target.value)} />
                  </div>
                  <button
                      onClick={handleTranslate}
                      disabled={isTranslating}
                      className="w-full sm:w-auto self-stretch sm:self-end px-6 py-2.5 bg-indigo-600 text-white font-semibold rounded-lg shadow-md hover:bg-indigo-700 disabled:bg-gray-500 disabled:cursor-not-allowed transition-all duration-300 focus:outline-none focus:ring-4 focus:ring-indigo-500 focus:ring-opacity-50"
                  >
                      {isTranslating ? 'Translating...' : 'Translate'}
                  </button>
              </div>
              {translationError && <p className="text-red-400 text-center mb-2">{translationError}</p>}
              {(translatedText || isTranslating) && (
                  <div className="w-full bg-gray-900 rounded-lg p-4 min-h-[100px] border border-gray-600">
                      {isTranslating && (
                          <div className="flex justify-center items-center h-full">
                              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-400"></div>
                          </div>
                      )}
                      {translatedText && (
                        <>
                          <pre className="text-gray-300 whitespace-pre-wrap font-sans text-md">{translatedText}</pre>
                          <button
                            onClick={handleExportTranslation}
                            className="mt-4 w-full flex items-center justify-center px-4 py-2 bg-gray-600 text-white font-semibold rounded-lg shadow-md hover:bg-gray-700 transition-all"
                          >
                            <ExportIcon />
                            Export Translation
                          </button>
                        </>
                      )}
                  </div>
              )}
          </div>
      </div>
      )}
    </div>
  );

  return (
    <div className="min-h-screen bg-gray-900 text-white flex flex-col items-center justify-center p-4 font-sans">
      <div className="w-full max-w-3xl flex flex-col items-center">
        <h1 className="text-4xl md:text-5xl font-bold text-center mb-2">
          Audio Transcription
        </h1>
        <p className="text-gray-400 text-lg text-center mb-8">
          Powered by Gemini
        </p>

        <div className="flex justify-center w-full mb-8 border-b border-gray-700">
          <button onClick={() => switchMode('live')} className={`px-6 py-3 text-lg font-medium transition-colors duration-200 ${mode === 'live' ? 'text-blue-400 border-b-2 border-blue-400' : 'text-gray-400 hover:text-white'}`}>
            Live Conversation
          </button>
          <button onClick={() => switchMode('file')} className={`px-6 py-3 text-lg font-medium transition-colors duration-200 ${mode === 'file' ? 'text-blue-400 border-b-2 border-blue-400' : 'text-gray-400 hover:text-white'}`}>
            Transcribe File
          </button>
        </div>

        {mode === 'live' && (
          <>
            <div className="mb-6 w-full max-w-xs">
              <LanguageSelector id="transcription-lang-live" label="Transcription Language" selectedLanguage={transcriptionLanguage} onChange={(e) => setTranscriptionLanguage(e.target.value)} />
            </div>
            <div className="relative mb-8">
              <button
                onClick={handleToggleRecording}
                disabled={status === 'CONNECTING' || status === 'STOPPING'}
                className={`w-24 h-24 rounded-full flex items-center justify-center transition-all duration-300 ease-in-out focus:outline-none focus:ring-4 focus:ring-opacity-50 ${isRecording ? 'bg-red-600 hover:bg-red-700 focus:ring-red-500' : 'bg-blue-600 hover:bg-blue-700 focus:ring-blue-500'} ${(status === 'CONNECTING' || status === 'STOPPING') ? 'cursor-not-allowed opacity-70' : ''} shadow-lg`}
                aria-label={isRecording ? "Stop recording" : "Start recording"}
              >
                {isRecording ? <StopIcon /> : <MicIcon />}
              </button>
              {status === 'RECORDING' && (
                <div aria-hidden="true" className="absolute top-0 left-0 w-24 h-24 rounded-full bg-red-500 opacity-75 animate-ping -z-10"></div>
              )}
            </div>

            <p className="text-gray-300 h-6 mb-6 text-center" aria-live="polite">
              {STATUS_MESSAGES[error ? 'ERROR' : status]}
              {error && <span className="text-red-400 block text-sm mt-1">{error}</span>}
            </p>

            <div className="w-full bg-gray-800 rounded-lg shadow-xl p-6 min-h-[200px] max-h-[50vh] overflow-y-auto border border-gray-700">
              {transcriptionHistory.length === 0 ? (
                <p className="text-gray-500 text-center italic">The conversation will appear here.</p>
              ) : (
                <div className="space-y-4">
                  {transcriptionHistory.map((entry, index) => (
                    <div key={index} className={`flex items-start gap-3 ${entry.speaker === 'user' ? 'justify-end' : ''}`}>
                      {entry.speaker === 'model' && <span className="flex-shrink-0 w-8 h-8 rounded-full bg-indigo-500 flex items-center justify-center font-bold" aria-label="Gemini">G</span>}
                      <p className={`text-gray-200 leading-relaxed text-lg p-3 rounded-lg whitespace-pre-wrap font-sans ${entry.speaker === 'user' ? 'bg-blue-600' : 'bg-gray-700'}`}>
                        {entry.text}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </div>
             {status === 'RECORDING' && currentUserTurn.length > 0 && (
              <div className="w-full bg-gray-700/50 rounded-lg p-4 mt-4 border border-gray-600 text-gray-300" aria-live="polite">
                {currentUserTurn.map((seg, i) => (
                  <span key={i} className="mr-2">
                    <span className="font-bold text-indigo-300">{seg.speaker}:</span> {seg.text}
                  </span>
                ))}
              </div>
            )}
            <TranslationSection hasContent={transcriptionHistory.length > 0} />
          </>
        )}

        {mode === 'file' && (
          <div className="w-full flex flex-col items-center space-y-6">
            <div className="w-full max-w-xs">
              <LanguageSelector id="transcription-lang-file" label="Transcription Language" selectedLanguage={transcriptionLanguage} onChange={(e) => setTranscriptionLanguage(e.target.value)} />
            </div>

            <div 
              className="w-full h-48 border-2 border-dashed border-gray-600 rounded-lg flex flex-col items-center justify-center text-center p-4 cursor-pointer hover:bg-gray-800 hover:border-gray-500 transition-colors"
              onClick={() => fileInputRef.current?.click()}
              onDrop={(e) => { e.preventDefault(); if (e.dataTransfer.files[0]) { setFile(e.dataTransfer.files[0]); } }}
              onDragOver={(e) => e.preventDefault()}
            >
              <input type="file" ref={fileInputRef} onChange={handleFileChange} accept="audio/*" className="hidden" />
              {file ? (
                <p className="text-lg text-green-400">Selected file: <span className="font-semibold">{file.name}</span></p>
              ) : (
                <>
                  <UploadIcon />
                  <p className="mt-2 text-gray-400">Click to upload or drag and drop an audio file</p>
                  <p className="text-sm text-gray-500">Supports WAV, MP3, OGG, and more</p>
                </>
              )}
            </div>

            <button
              onClick={handleTranscribeFile}
              disabled={!file || isFileTranscribing}
              className="px-8 py-3 bg-blue-600 text-white font-semibold rounded-lg shadow-md hover:bg-blue-700 disabled:bg-gray-500 disabled:cursor-not-allowed transition-all duration-300 focus:outline-none focus:ring-4 focus:ring-blue-500 focus:ring-opacity-50"
            >
              {isFileTranscribing ? 'Transcribing...' : 'Transcribe File'}
            </button>
            
            {(fileTranscription || isFileTranscribing || fileError) && (
              <div className="w-full bg-gray-800 rounded-lg shadow-xl p-6 min-h-[200px] max-h-[50vh] overflow-y-auto border border-gray-700">
                {fileError && <p className="text-red-400 text-center">{fileError}</p>}
                {isFileTranscribing && (
                  <div className="flex justify-center items-center h-full">
                    <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-400"></div>
                  </div>
                )}
                {fileTranscription && <pre className="text-gray-200 whitespace-pre-wrap font-sans text-lg">{fileTranscription}</pre>}
              </div>
            )}
            <TranslationSection hasContent={!!fileTranscription} />
          </div>
        )}
      </div>
    </div>
  );
};

export default App;
