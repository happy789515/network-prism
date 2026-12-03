import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Link2,
  Lock,
  Pencil,
  Plug,
  PlugZap,
  Plus,
  RefreshCw,
  Save,
  Server,
  Shield,
  SlidersHorizontal,
  Terminal,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import {
  LOCAL_HOST_ID,
  type HostConnectionHealth,
  type HostInfoDto,
  type HostOs,
  type HostTransportMode,
  type RemoteAgentStatus,
  type SshAuthMode,
} from '../types/network';
import { usePrismStore } from '../store/usePrismStore';
import { DeleteHostConfirmModal } from './DeleteHostConfirmModal';

function generateRandomToken(byteLen = 18): string {
  const bytes = new Uint8Array(byteLen);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < byteLen; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function getHealthBadge(health: HostConnectionHealth): {
  label: string;
  className: string;
} {
  switch (health) {
    case 'connected':
      return {
        label: '연결됨',
        className: 'border-emerald-400/50 bg-emerald-500/15 text-emerald-200',
      };
    case 'simulated':
      return {
        label: '시뮬레이션',
        className: 'border-cyan-400/50 bg-cyan-500/15 text-cyan-200',
      };
    case 'connecting':
      return {
        label: '연결 중',
        className: 'border-amber-400/50 bg-amber-500/15 text-amber-200 animate-pulse',
      };
    case 'auth-failed':
      return {
        label: '인증 실패',
        className: 'border-rose-400/55 bg-rose-500/20 text-rose-200',
      };
    case 'error':
      return {
        label: '연결 오류',
        className: 'border-rose-400/55 bg-rose-500/20 text-rose-200',
      };
    case 'disconnected':
    default:
      return {
        label: '연결 끊김',
        className: 'border-slate-600/60 bg-slate-800/60 text-slate-300',
      };
  }
}

function getAgentStatusBadge(
  status: RemoteAgentStatus,
  remoteVersion?: string | null,
  expectedVersion?: string | null,
): { label: string; className: string } | null {
  switch (status) {
    case 'not-installed':
      return {
        label: '에이전트 미설치',
        className: 'border-rose-400/50 bg-rose-500/15 text-rose-200',
      };
    case 'outdated': {
      const currentVer = remoteVersion ? `v${remoteVersion}` : '구버전';
      const targetVer = expectedVersion ? ` → v${expectedVersion}` : '';
      return {
        label: `업데이트 필요 (${currentVer}${targetVer})`,
        className: 'border-amber-400/50 bg-amber-500/15 text-amber-200',
      };
    }
    case 'ready':
      return {
        label: `agent ${remoteVersion ? `v${remoteVersion}` : 'ready'}`,
        className: 'border-emerald-400/45 bg-emerald-500/15 text-emerald-200',
      };
    case 'unknown':
    default:
      return null;
  }
}

type ModalView = 'list' | 'register' | 'edit';

export function HostRegisterModal(): JSX.Element | null {
  const hostRegisterOpen = usePrismStore((s) => s.hostRegisterOpen);
  const hostEditTargetId = usePrismStore((s) => s.hostEditTargetId);
  const setHostRegisterOpen = usePrismStore((s) => s.setHostRegisterOpen);
  const hosts = usePrismStore((s) => s.hosts);
  const registerHost = usePrismStore((s) => s.registerHost);
  const updateHost = usePrismStore((s) => s.updateHost);
  const removeHost = usePrismStore((s) => s.removeHost);
  const connectHost = usePrismStore((s) => s.connectHost);
  const disconnectHost = usePrismStore((s) => s.disconnectHost);
  const deployRemoteAgent = usePrismStore((s) => s.deployRemoteAgent);
  const refreshHosts = usePrismStore((s) => s.refreshHosts);
  const focusGalaxy = usePrismStore((s) => s.focusGalaxy);

  const [modalView, setModalView] = useState<ModalView>('list');
  const [editingHostId, setEditingHostId] = useState<string | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const [label, setLabel] = useState('');
  const [os, setOs] = useState<HostOs>('linux');
  const [transport, setTransport] = useState<HostTransportMode>('ssh-tunnel');
  const [endpoint, setEndpoint] = useState('ws://192.168.1.50:7749');
  const [sshHost, setSshHost] = useState('');
  const [sshPort, setSshPort] = useState('22');
  const [sshUser, setSshUser] = useState('ubuntu');
  const [sshAuthMode, setSshAuthMode] = useState<SshAuthMode>('key');
  const [identityFile, setIdentityFile] = useState('');
  const [sshPassword, setSshPassword] = useState('');
  const [showSshPassword, setShowSshPassword] = useState(false);
  const [remoteAgentPort, setRemoteAgentPort] = useState('7749');
  const [token, setToken] = useState(() => generateRandomToken());
  const [autoConnect, setAutoConnect] = useState(true);

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [deployStatusMsg, setDeployStatusMsg] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedSetcap, setCopiedSetcap] = useState(false);
  const [busyHostId, setBusyHostId] = useState<string | null>(null);
  const [reconnectPasswordTarget, setReconnectPasswordTarget] = useState<string | null>(null);
  const [reconnectPassword, setReconnectPassword] = useState('');
  const [deleteConfirmHost, setDeleteConfirmHost] = useState<{ hostId: string; label: string } | null>(null);

  const remoteHosts = useMemo(
    () => hosts.filter((h) => h.hostId !== LOCAL_HOST_ID),
    [hosts],
  );

  const editingHost = useMemo(
    () => (editingHostId ? remoteHosts.find((h) => h.hostId === editingHostId) ?? null : null),
    [editingHostId, remoteHosts],
  );
  const isEditing = modalView === 'edit' && editingHost !== null;

  const resetFormFields = useCallback(() => {
    setLabel('');
    setOs('linux');
    setTransport('ssh-tunnel');
    setEndpoint('ws://192.168.1.50:7749');
    setSshHost('');
    setSshPort('22');
    setSshUser('ubuntu');
    setSshAuthMode('key');
    setIdentityFile('');
    setSshPassword('');
    setShowSshPassword(false);
    setRemoteAgentPort('7749');
    setToken(generateRandomToken());
    setAutoConnect(true);
    setErrorMsg(null);
  }, []);

  const returnToListView = useCallback(() => {
    setEditingHostId(null);
    setModalView('list');
    resetFormFields();
  }, [resetFormFields]);

  const openRegisterView = useCallback(() => {
    setEditingHostId(null);
    setDeployStatusMsg(null);
    resetFormFields();
    setModalView('register');
    scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [resetFormFields]);

  const startEditHost = useCallback((host: HostInfoDto) => {
    setEditingHostId(host.hostId);
    setModalView('edit');
    setLabel(host.label);
    setOs(host.os);
    setTransport(host.transport);
    setEndpoint(host.endpoint ?? 'ws://192.168.1.50:7749');

    if (host.sshConfig) {
      setSshHost(host.sshConfig.sshHost);
      setSshPort(String(host.sshConfig.sshPort));
      setSshUser(host.sshConfig.sshUser);
      setSshAuthMode(host.sshConfig.authMode ?? 'key');
      setIdentityFile(host.sshConfig.identityFile ?? '');
      setRemoteAgentPort(String(host.sshConfig.remoteAgentPort));
    } else {
      setSshHost('');
      setSshPort('22');
      setSshUser(host.os === 'windows' ? 'Administrator' : 'ubuntu');
      setSshAuthMode('key');
      setIdentityFile('');
      const epPortMatch = host.endpoint?.match(/:(\d+)(?:\/|$)/);
      setRemoteAgentPort(epPortMatch?.[1] ?? '7749');
    }

    setSshPassword('');
    setShowSshPassword(false);
    setToken('');
    setAutoConnect(host.autoConnect ?? true);
    setErrorMsg(null);
    setDeployStatusMsg(null);
    setReconnectPasswordTarget(null);
    setReconnectPassword('');
    scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  useEffect(() => {
    if (modalView === 'edit' && editingHost === null) {
      returnToListView();
    }
  }, [editingHost, modalView, returnToListView]);

  useEffect(() => {
    if (!hostRegisterOpen) {
      returnToListView();
      setDeployStatusMsg(null);
      setReconnectPasswordTarget(null);
      setReconnectPassword('');
      setDeleteConfirmHost(null);
      return;
    }
    setErrorMsg(null);
    void refreshHosts();
    if (hostEditTargetId) {
      const target = hosts.find((h) => h.hostId === hostEditTargetId);
      if (target) {
        startEditHost(target);
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setHostRegisterOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hostRegisterOpen, hostEditTargetId, refreshHosts, returnToListView, setHostRegisterOpen, startEditHost]);

  const parsedRemotePort = useMemo(() => {
    const num = Number(remoteAgentPort);
    return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : 7749;
  }, [remoteAgentPort]);

  const parsedSshPort = useMemo(() => {
    const num = Number(sshPort);
    return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : 22;
  }, [sshPort]);

  const cliCommand = useMemo(() => {
    const binary = os === 'windows' ? 'prism-agent.exe' : 'prism-agent';
    const safeLabel = (label.trim() || 'remote-node').replace(/"/g, '\\"');
    const tokenPlaceholder = isEditing ? '<EXISTING_TOKEN>' : '<TOKEN>';
    const safeToken = (token.trim() || tokenPlaceholder).replace(/"/g, '\\"');
    const listenAddr =
      transport === 'ssh-tunnel'
        ? `127.0.0.1:${parsedRemotePort}`
        : `0.0.0.0:${parsedRemotePort}`;
    return `${binary} --label "${safeLabel}" --listen ${listenAddr} --token "${safeToken}"`;
  }, [os, label, token, transport, parsedRemotePort, isEditing]);

  const linuxSetcapCmd =
    'sudo setcap cap_net_raw,cap_net_admin,cap_dac_read_search,cap_sys_ptrace=eip $(which prism-agent)';

  if (!hostRegisterOpen) {
    return null;
  }

  const handleCopy = async (text: string, which: 'cmd' | 'setcap') => {
    try {
      await navigator.clipboard.writeText(text);
      if (which === 'cmd') {
        setCopiedCmd(true);
        setTimeout(() => setCopiedCmd(false), 2000);
      } else {
        setCopiedSetcap(true);
        setTimeout(() => setCopiedSetcap(false), 2000);
      }
    } catch {
      // Clipboard may be restricted in headless contexts
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setDeployStatusMsg(null);

    const trimmedLabel = label.trim();
    const trimmedToken = token.trim();
    if (!trimmedLabel) {
      setErrorMsg('은하 라벨(호스트 이름)을 입력하세요.');
      return;
    }
    if (!isEditing && !trimmedToken) {
      setErrorMsg('Bearer 토큰을 입력하거나 생성하세요.');
      return;
    }

    if (transport === 'direct') {
      const trimmedEndpoint = endpoint.trim();
      if (!trimmedEndpoint) {
        setErrorMsg('Direct WebSocket 엔드포인트(예: ws://10.0.1.25:7749)를 입력하세요.');
        return;
      }
    } else {
      if (!sshHost.trim()) {
        setErrorMsg('SSH 호스트 주소(IP 또는 도메인)를 입력하세요.');
        return;
      }
      if (!sshUser.trim()) {
        setErrorMsg('SSH 사용자 이름을 입력하세요.');
        return;
      }
      if (!isEditing && sshAuthMode === 'password' && !sshPassword) {
        setErrorMsg('SSH 비밀번호 인증을 선택한 경우 비밀번호를 입력하세요.');
        return;
      }
    }

    const sshConfigPayload =
      transport === 'ssh-tunnel'
        ? {
            sshHost: sshHost.trim(),
            sshPort: parsedSshPort,
            sshUser: sshUser.trim(),
            authMode: sshAuthMode,
            identityFile:
              sshAuthMode === 'key' && identityFile.trim() ? identityFile.trim() : null,
            remoteAgentPort: parsedRemotePort,
          }
        : null;

    setSubmitting(true);
    try {
      if (isEditing && editingHostId) {
        await updateHost({
          hostId: editingHostId,
          label: trimmedLabel,
          os,
          transport,
          endpoint: transport === 'direct' ? endpoint.trim() : null,
          sshConfig: sshConfigPayload,
          token: trimmedToken ? trimmedToken : null,
          sshPassword:
            transport === 'ssh-tunnel' && sshAuthMode === 'password' && sshPassword
              ? sshPassword
              : null,
          autoConnect,
        });
        returnToListView();
        setDeployStatusMsg(`은하 호스트 '${trimmedLabel}' 설정이 수정되었습니다.`);
      } else {
        const created = await registerHost({
          label: trimmedLabel,
          os,
          transport,
          endpoint: transport === 'direct' ? endpoint.trim() : null,
          sshConfig: sshConfigPayload,
          token: trimmedToken,
          sshPassword:
            transport === 'ssh-tunnel' && sshAuthMode === 'password' ? sshPassword : null,
          autoConnect,
        });
        returnToListView();
        setDeployStatusMsg(`은하 호스트 '${created.label}'이(가) 등록되었습니다.`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleHostAction = async (
    hostId: string,
    action: 'connect' | 'disconnect' | 'remove' | 'deploy',
    password?: string,
  ) => {
    setBusyHostId(hostId);
    setErrorMsg(null);
    setDeployStatusMsg(null);
    try {
      if (action === 'connect') {
        await connectHost(hostId, password);
        if (reconnectPasswordTarget === hostId) {
          setReconnectPasswordTarget(null);
          setReconnectPassword('');
        }
      } else if (action === 'deploy') {
        const res = await deployRemoteAgent(hostId, password);
        setDeployStatusMsg(res.message);
        if (reconnectPasswordTarget === hostId) {
          setReconnectPasswordTarget(null);
          setReconnectPassword('');
        }
      } else if (action === 'disconnect') {
        await disconnectHost(hostId);
      } else {
        await removeHost(hostId);
        if (editingHostId === hostId) {
          returnToListView();
        }
        if (reconnectPasswordTarget === hostId) {
          setReconnectPasswordTarget(null);
          setReconnectPassword('');
        }
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyHostId(null);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="은하 호스트 관리"
      onClick={() => setHostRegisterOpen(false)}
      className="pointer-events-auto fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 backdrop-blur-sm p-3 sm:p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-3xl max-h-[90vh] flex flex-col rounded-2xl border border-cyan-500/30 bg-slate-950/95 shadow-[0_0_45px_rgba(0,240,255,0.2)] overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-cyan-500/20 bg-slate-900/60">
          <div className="flex items-center gap-2.5">
            <span
              className={`flex h-8 w-8 items-center justify-center rounded-xl border ${
                isEditing
                  ? 'border-amber-400/50 bg-amber-500/15 text-amber-300'
                  : 'border-cyan-400/50 bg-cyan-500/15 text-cyan-300'
              }`}
            >
              {modalView === 'list' ? (
                <SlidersHorizontal className="h-4 w-4" />
              ) : isEditing ? (
                <Pencil className="h-4 w-4" />
              ) : (
                <Server className="h-4 w-4" />
              )}
            </span>
            <div>
              <h2 className="font-mono text-sm font-bold tracking-wider text-cyan-100 uppercase">
                {modalView === 'list'
                  ? 'Manage Galaxies'
                  : isEditing
                    ? 'Edit Remote Galaxy'
                    : 'Register Remote Galaxy'}
              </h2>
              <p className="text-[11px] text-slate-400">
                {modalView === 'list'
                  ? '등록된 원격 은하 호스트를 관리하거나 새 은하를 등록합니다.'
                  : isEditing
                    ? `등록된 원격 호스트 '${editingHost?.label}' (${editingHost?.hostId}) 설정을 수정합니다.`
                    : 'Linux/Windows 원격 호스트의 `prism-agent`를 연결하여 멀티 은하 텔레메트리를 구성합니다.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setHostRegisterOpen(false)}
            aria-label="모달 닫기"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-cyan-200 transition"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {(errorMsg || deployStatusMsg) && (
          <div className="px-5 pt-3 space-y-2">
            {errorMsg && (
              <div className="rounded-xl border border-rose-500/50 bg-rose-950/50 px-3.5 py-2.5 text-xs text-rose-200">
                {errorMsg}
              </div>
            )}
            {deployStatusMsg && (
              <div className="rounded-xl border border-emerald-500/50 bg-emerald-950/50 px-3.5 py-2.5 text-xs text-emerald-200">
                {deployStatusMsg}
              </div>
            )}
          </div>
        )}

        {/* Scrollable Content */}
        <div
          ref={scrollContainerRef}
          className="flex-1 min-h-0 overflow-y-auto cosmos-scrollbar p-5 space-y-5"
        >
          {modalView !== 'list' && (
            <>
              <div
                className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-xs ${
                  isEditing
                    ? 'border-amber-400/45 bg-amber-500/10 text-amber-100'
                    : 'border-cyan-400/35 bg-cyan-500/10 text-cyan-100'
                }`}
              >
                <div className="flex items-center gap-2 min-w-0">
                  {isEditing ? (
                    <Pencil className="h-3.5 w-3.5 text-amber-300 shrink-0" />
                  ) : (
                    <Server className="h-3.5 w-3.5 text-cyan-300 shrink-0" />
                  )}
                  <span className="truncate">
                    {isEditing && editingHost ? (
                      <>
                        수정 중: <strong className="text-amber-50">{editingHost.label}</strong>{' '}
                        <span className="font-mono text-[10px] text-amber-200/80">
                          ({editingHost.hostId})
                        </span>
                      </>
                    ) : (
                      '새 원격 은하 호스트 등록'
                    )}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={returnToListView}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-950/80 px-2.5 py-1 text-[11px] font-semibold text-slate-200 hover:border-cyan-400/50 hover:text-cyan-100 transition shrink-0"
                >
                  <ArrowLeft className="h-3 w-3" />
                  <span>목록으로</span>
                </button>
              </div>

              {/* Register / Edit Form */}
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {/* Label */}
              <div>
                <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-400 mb-1">
                  Galaxy Label
                </label>
                <input
                  type="text"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="prod-api-01"
                  className="w-full rounded-lg border border-slate-700/80 bg-slate-900/80 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/70 focus:outline-none"
                />
              </div>

              {/* OS */}
              <div>
                <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-400 mb-1">
                  Target OS
                </label>
                <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-slate-800 bg-slate-900/70 p-1">
                  <button
                    type="button"
                    onClick={() => {
                      setOs('linux');
                      if (!sshUser || sshUser === 'Administrator') setSshUser('ubuntu');
                    }}
                    className={`rounded-md py-1.5 font-mono text-[11px] font-semibold transition ${
                      os === 'linux'
                        ? 'border border-emerald-400/60 bg-emerald-500/20 text-emerald-100'
                        : 'border border-transparent text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Linux
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setOs('windows');
                      if (!sshUser || sshUser === 'ubuntu') setSshUser('Administrator');
                    }}
                    className={`rounded-md py-1.5 font-mono text-[11px] font-semibold transition ${
                      os === 'windows'
                        ? 'border border-sky-400/60 bg-sky-500/20 text-sky-100'
                        : 'border border-transparent text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Windows
                  </button>
                </div>
              </div>

              {/* Transport */}
              <div>
                <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-400 mb-1">
                  Transport
                </label>
                <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-slate-800 bg-slate-900/70 p-1">
                  <button
                    type="button"
                    onClick={() => setTransport('ssh-tunnel')}
                    className={`rounded-md py-1.5 font-mono text-[11px] font-semibold transition ${
                      transport === 'ssh-tunnel'
                        ? 'border border-cyan-400/60 bg-cyan-500/20 text-cyan-100'
                        : 'border border-transparent text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    SSH Tunnel
                  </button>
                  <button
                    type="button"
                    onClick={() => setTransport('direct')}
                    className={`rounded-md py-1.5 font-mono text-[11px] font-semibold transition ${
                      transport === 'direct'
                        ? 'border border-cyan-400/60 bg-cyan-500/20 text-cyan-100'
                        : 'border border-transparent text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Direct WS
                  </button>
                </div>
              </div>
            </div>

            {/* Transport-specific fields */}
            {transport === 'direct' ? (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-400 mb-1">
                    Direct WebSocket Endpoint
                  </label>
                  <input
                    type="text"
                    value={endpoint}
                    onChange={(e) => setEndpoint(e.target.value)}
                    placeholder="ws://10.0.1.25:7749"
                    className="w-full rounded-lg border border-slate-700/80 bg-slate-900/80 px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/70 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-400 mb-1">
                    Agent Port (CLI Hint)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={remoteAgentPort}
                    onChange={(e) => setRemoteAgentPort(e.target.value)}
                    className="w-full rounded-lg border border-slate-700/80 bg-slate-900/80 px-3 py-2 font-mono text-xs text-slate-100 focus:border-cyan-400/70 focus:outline-none"
                  />
                </div>
              </div>
            ) : (
              <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/45 p-3">
                <div className="grid grid-cols-2 sm:grid-cols-6 gap-2.5">
                  <div className="col-span-2 sm:col-span-2">
                    <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-400 mb-1">
                      SSH Host
                    </label>
                    <input
                      type="text"
                      value={sshHost}
                      onChange={(e) => setSshHost(e.target.value)}
                      placeholder="10.0.1.25"
                      className="w-full rounded-lg border border-slate-700/80 bg-slate-950/80 px-2.5 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/70 focus:outline-none"
                    />
                  </div>
                  <div className="col-span-1 sm:col-span-1">
                    <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-400 mb-1">
                      SSH Port
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={sshPort}
                      onChange={(e) => setSshPort(e.target.value)}
                      className="w-full rounded-lg border border-slate-700/80 bg-slate-950/80 px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-cyan-400/70 focus:outline-none"
                    />
                  </div>
                  <div className="col-span-1 sm:col-span-2">
                    <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-400 mb-1">
                      SSH User
                    </label>
                    <input
                      type="text"
                      value={sshUser}
                      onChange={(e) => setSshUser(e.target.value)}
                      placeholder="ubuntu"
                      className="w-full rounded-lg border border-slate-700/80 bg-slate-950/80 px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-cyan-400/70 focus:outline-none"
                    />
                  </div>
                  <div className="col-span-2 sm:col-span-1">
                    <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-400 mb-1">
                      Agent Port
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={remoteAgentPort}
                      onChange={(e) => setRemoteAgentPort(e.target.value)}
                      className="w-full rounded-lg border border-slate-700/80 bg-slate-950/80 px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-cyan-400/70 focus:outline-none"
                    />
                  </div>
                </div>

                {/* SSH Auth Mode + Credential */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 items-start">
                  <div>
                    <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-400 mb-1">
                      SSH 인증 방식
                    </label>
                    <div className="grid grid-cols-2 gap-1 rounded-lg border border-slate-800 bg-slate-950/75 p-1">
                      <button
                        type="button"
                        onClick={() => setSshAuthMode('key')}
                        className={`rounded-md py-1 font-mono text-[11px] font-semibold transition ${
                          sshAuthMode === 'key'
                            ? 'border border-cyan-400/60 bg-cyan-500/20 text-cyan-100'
                            : 'border border-transparent text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        SSH 키 인증
                      </button>
                      <button
                        type="button"
                        onClick={() => setSshAuthMode('password')}
                        className={`rounded-md py-1 font-mono text-[11px] font-semibold transition ${
                          sshAuthMode === 'password'
                            ? 'border border-amber-400/60 bg-amber-500/20 text-amber-100'
                            : 'border border-transparent text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        비밀번호 인증
                      </button>
                    </div>
                  </div>

                  {sshAuthMode === 'key' ? (
                    <div className="sm:col-span-2">
                      <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-400 mb-1">
                        Identity Key (비워두면 기본 ~/.ssh/id_ed25519 자동 사용)
                      </label>
                      <input
                        type="text"
                        value={identityFile}
                        onChange={(e) => setIdentityFile(e.target.value)}
                        placeholder="~/.ssh/id_ed25519"
                        className="w-full rounded-lg border border-slate-700/80 bg-slate-950/80 px-2.5 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-400/70 focus:outline-none"
                      />
                    </div>
                  ) : (
                    <div className="sm:col-span-2 space-y-1">
                      <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-400">
                        SSH Password
                      </label>
                      <div className="relative">
                        <Lock className="h-3.5 w-3.5 text-amber-300 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          type={showSshPassword ? 'text' : 'password'}
                          value={sshPassword}
                          onChange={(e) => setSshPassword(e.target.value)}
                          placeholder={
                            isEditing
                              ? editingHost?.sshPasswordCached
                                ? '비워두면 저장된 비밀번호 유지 (변경 시 입력)'
                                : '비워두면 비밀번호 미지정 상태로 저장'
                              : '서버 SSH 비밀번호 입력'
                          }
                          autoComplete="off"
                          className="w-full rounded-lg border border-slate-700/80 bg-slate-950/80 pl-8 pr-9 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-amber-400/70 focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => setShowSshPassword((v) => !v)}
                          aria-label={showSshPassword ? '비밀번호 숨기기' : '비밀번호 보기'}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200 transition"
                        >
                          {showSshPassword ? (
                            <EyeOff className="h-3.5 w-3.5" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                      <p className="text-[10px] text-amber-200/75">
                        {isEditing
                          ? '비워두면 저장된 비밀번호를 유지합니다. Windows에서는 현재 사용자 계정에 바인딩된 Windows DPAPI로 암호화되어 재시작 후에도 자동 재사용됩니다.'
                          : 'Windows에서는 현재 사용자 계정에 바인딩된 Windows DPAPI로 암호화되어 저장되며, 앱 재시작 후에도 자동으로 재사용됩니다.'}
                      </p>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Bearer Token */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
              <div className="sm:col-span-2">
                <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-400 mb-1">
                  Bearer Token{isEditing ? ' (비워두면 기존 토큰 유지)' : ''}
                </label>
                <div className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <KeyRound className="h-3.5 w-3.5 text-cyan-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                      placeholder={isEditing ? '비워두면 기존 Bearer 토큰 유지' : undefined}
                      className="w-full rounded-lg border border-slate-700/80 bg-slate-900/80 pl-8 pr-3 py-2 font-mono text-xs text-cyan-100 placeholder:text-slate-500 focus:border-cyan-400/70 focus:outline-none"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => setToken(generateRandomToken())}
                    title="새 랜덤 토큰 생성"
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700/80 bg-slate-900 px-2.5 py-2 text-xs text-slate-200 hover:border-cyan-400/60 hover:text-cyan-100 transition shrink-0"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>랜덤 생성</span>
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-between sm:justify-end gap-2.5">
                <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={autoConnect}
                    onChange={(e) => setAutoConnect(e.target.checked)}
                    className="rounded border-slate-600 bg-slate-900 text-cyan-400 focus:ring-cyan-400/40"
                  />
                  <span>{isEditing ? '저장 후 자동 연결' : '등록 즉시 연결'}</span>
                </label>

                <button
                  type="button"
                  onClick={returnToListView}
                  disabled={submitting}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-300 hover:border-slate-500 hover:text-slate-100 disabled:opacity-50 transition"
                >
                  취소
                </button>

                <button
                  type="submit"
                  disabled={submitting}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-4 py-2 text-xs font-bold transition disabled:opacity-50 ${
                    isEditing
                      ? 'border-amber-400/70 bg-amber-500/20 text-amber-100 shadow-[0_0_16px_rgba(251,191,36,0.2)] hover:bg-amber-500/30'
                      : 'border-cyan-400/70 bg-cyan-500/20 text-cyan-100 shadow-[0_0_16px_rgba(0,240,255,0.2)] hover:bg-cyan-500/30'
                  }`}
                >
                  {isEditing ? (
                    <Save className="h-3.5 w-3.5" />
                  ) : (
                    <Link2 className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {submitting
                      ? isEditing
                        ? '저장 중...'
                        : '등록 중...'
                      : isEditing
                        ? '수정 저장'
                        : '은하 등록'}
                  </span>
                </button>
              </div>
            </div>

            {/* One-line prism-agent CLI command + Linux setcap hint */}
            <div className="rounded-xl border border-cyan-500/25 bg-slate-900/70 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-cyan-300">
                  <Terminal className="h-3.5 w-3.5" />
                  원격 서버 실행 커맨드 (1-Line CLI)
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopy(cliCommand, 'cmd')}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[10px] text-slate-200 hover:border-cyan-400/60 hover:text-cyan-100 transition"
                >
                  {copiedCmd ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-400" />
                      <span className="text-emerald-300">복사됨</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      <span>커맨드 복사</span>
                    </>
                  )}
                </button>
              </div>
              <pre className="overflow-x-auto cosmos-scrollbar rounded-lg border border-slate-800 bg-slate-950/90 px-3 py-2 font-mono text-[11px] text-cyan-100 select-all">
                {cliCommand}
              </pre>

              {os === 'linux' && (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-emerald-200/85">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Shield className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                    <span className="truncate">
                      Linux 비루트 실캡처 권한 부여:{' '}
                      <code className="font-mono text-[10px] text-emerald-300">
                        {linuxSetcapCmd}
                      </code>
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopy(linuxSetcapCmd, 'setcap')}
                    className="inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] text-emerald-200 hover:bg-emerald-500/20 transition shrink-0"
                  >
                    {copiedSetcap ? '복사됨' : 'setcap 복사'}
                  </button>
                </div>
              )}
            </div>
          </form>
            </>
          )}

          {/* Registered Hosts List */}
          {modalView === 'list' && (
            remoteHosts.length === 0 ? (
              <div className="min-h-[260px] flex flex-col items-center justify-center text-center gap-4 py-10">
                <span className="flex h-14 w-14 items-center justify-center rounded-2xl border border-cyan-500/35 bg-cyan-500/10 text-cyan-300 shadow-[0_0_24px_rgba(0,240,255,0.14)]">
                  <Server className="h-6 w-6" />
                </span>
                <div className="space-y-1 max-w-md">
                  <h3 className="text-sm font-semibold text-slate-100">
                    등록된 은하 호스트가 없습니다
                  </h3>
                  <p className="text-xs text-slate-400 leading-relaxed">
                    원격 Linux/Windows 서버의 `prism-agent`를 등록해 멀티 은하 텔레메트리를 시작하세요.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={openRegisterView}
                  className="inline-flex items-center gap-2 rounded-xl border border-cyan-400/70 bg-cyan-500/20 px-5 py-2.5 text-xs font-bold text-cyan-100 shadow-[0_0_20px_rgba(0,240,255,0.22)] transition hover:border-cyan-300 hover:bg-cyan-500/30"
                >
                  <Plus className="h-4 w-4" />
                  <span>은하 호스트 등록하기</span>
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="font-mono text-xs font-semibold uppercase tracking-wider text-slate-300">
                    등록된 은하 호스트 ({remoteHosts.length})
                  </h3>
                </div>

                <div className="space-y-2">
                  {remoteHosts.map((host) => {
                const isLocal = host.hostId === LOCAL_HOST_ID;
                const isDemo = Boolean(host.isDemo);
                const badge = getHealthBadge(host.health);
                const isConnectedLike =
                  host.health === 'connected' ||
                  host.health === 'connecting' ||
                  host.health === 'simulated';
                const busy = busyHostId === host.hostId;
                const isPasswordSsh =
                  !isLocal &&
                  host.transport === 'ssh-tunnel' &&
                  host.sshConfig?.authMode === 'password';
                const isLinuxSsh =
                  !isLocal &&
                  !isDemo &&
                  host.transport === 'ssh-tunnel' &&
                  host.os === 'linux';
                const agentStatus = host.agentStatus ?? 'unknown';
                const agentNeedsInstallOrUpdate =
                  isLinuxSsh &&
                  (agentStatus === 'not-installed' || agentStatus === 'outdated');
                const agentBadge = isLinuxSsh
                  ? getAgentStatusBadge(
                      agentStatus,
                      host.remoteAgentVersion,
                      host.expectedAgentVersion,
                    )
                  : null;
                const deployLabel =
                  agentStatus === 'not-installed'
                    ? '에이전트 설치'
                    : agentStatus === 'outdated'
                      ? '에이전트 업데이트'
                      : '에이전트 설치/업데이트';
                const deployBtnClassName = agentNeedsInstallOrUpdate
                  ? agentStatus === 'outdated'
                    ? 'inline-flex items-center gap-1 rounded-lg border border-amber-300/80 bg-amber-500/25 px-2.5 py-1.5 text-[11px] font-semibold text-amber-50 shadow-[0_0_12px_rgba(251,191,36,0.28)] hover:bg-amber-500/35 disabled:opacity-45 transition'
                    : 'inline-flex items-center gap-1 rounded-lg border border-cyan-300/80 bg-cyan-500/25 px-2.5 py-1.5 text-[11px] font-semibold text-cyan-50 shadow-[0_0_12px_rgba(34,211,238,0.28)] hover:bg-cyan-500/35 disabled:opacity-45 transition'
                  : 'inline-flex items-center gap-1 rounded-lg border border-cyan-400/50 bg-cyan-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-cyan-100 hover:bg-cyan-500/25 disabled:opacity-45 transition';
                const needsPasswordPrompt = isPasswordSsh && !host.sshPasswordCached;
                const isPromptOpen = reconnectPasswordTarget === host.hostId;
                const isRowEditing = editingHostId === host.hostId;

                return (
                  <div
                    key={host.hostId}
                    className={`rounded-xl border px-3.5 py-2.5 space-y-2 transition ${
                      isRowEditing
                        ? 'border-amber-400/60 bg-amber-950/15'
                        : 'border-slate-800 bg-slate-900/60'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              focusGalaxy(host.hostId);
                              setHostRegisterOpen(false);
                            }}
                            className="font-semibold text-xs text-cyan-100 hover:text-cyan-300 transition truncate"
                          >
                            {host.label}
                          </button>
                          <span
                            className={`rounded border px-1.5 py-0.2 font-mono text-[9px] font-bold uppercase ${
                              host.os === 'linux'
                                ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-300'
                                : 'border-sky-400/40 bg-sky-500/15 text-sky-300'
                            }`}
                          >
                            {host.os}
                          </span>
                          <span className="rounded border border-slate-700 bg-slate-950/70 px-1.5 py-0.2 font-mono text-[9px] text-slate-300 uppercase">
                            {isLocal
                              ? 'LOCAL'
                              : isDemo
                                ? 'DEMO'
                                : host.transport}
                          </span>
                          {!isLocal && !isDemo && host.simulated && (
                            <span className="rounded border border-amber-400/40 bg-amber-500/15 px-1.5 py-0.2 font-mono text-[9px] font-bold text-amber-200 uppercase">
                              SIM
                            </span>
                          )}
                          {!isLocal && host.transport === 'ssh-tunnel' && (
                            <span
                              className={`rounded border px-1.5 py-0.2 font-mono text-[9px] ${
                                isPasswordSsh
                                  ? 'border-amber-400/40 bg-amber-500/10 text-amber-200'
                                  : 'border-cyan-400/35 bg-cyan-500/10 text-cyan-200'
                              }`}
                            >
                              {isPasswordSsh ? 'SSH 비밀번호' : 'SSH 키'}
                            </span>
                          )}
                          {agentBadge && (
                            <span
                              className={`rounded border px-1.5 py-0.2 font-mono text-[9px] ${agentBadge.className}`}
                            >
                              {agentBadge.label}
                            </span>
                          )}
                          <span
                            className={`rounded-full border px-2 py-0.2 font-mono text-[10px] ${badge.className}`}
                          >
                            {badge.label}
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-slate-400">
                          <span>id: {host.hostId}</span>
                          {host.endpoint && <span>· {host.endpoint}</span>}
                          {host.sshConfig && (
                            <span>
                              · ssh {host.sshConfig.sshUser}@{host.sshConfig.sshHost}:
                              {host.sshConfig.sshPort} → :{host.sshConfig.remoteAgentPort}
                            </span>
                          )}
                          {host.hostIps.length > 0 && (
                            <span>· IPs: {host.hostIps.join(', ')}</span>
                          )}
                        </div>
                        {host.message && (
                          <div className="text-[11px] text-slate-300">{host.message}</div>
                        )}
                      </div>

                      {!isLocal && (
                        <div className="flex items-center gap-1.5 shrink-0">
                          {isLinuxSsh && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                if (needsPasswordPrompt) {
                                  setReconnectPasswordTarget(
                                    isPromptOpen ? null : host.hostId,
                                  );
                                  setReconnectPassword('');
                                } else {
                                  void handleHostAction(host.hostId, 'deploy');
                                }
                              }}
                              title="SSH로 최신 prism-agent 바이너리를 원격 서버(~/.local/bin/prism-agent)에 자동 설치/업데이트하고 실행합니다."
                              className={deployBtnClassName}
                            >
                              <UploadCloud className={`h-3 w-3 ${busy ? 'animate-pulse' : ''}`} />
                              <span>{busy ? '배포 중...' : deployLabel}</span>
                            </button>
                          )}
                          {isConnectedLike ? (
                            <button
                              type="button"
                              disabled={busy || isDemo}
                              onClick={() => void handleHostAction(host.hostId, 'disconnect')}
                              className="inline-flex items-center gap-1 rounded-lg border border-amber-400/45 bg-amber-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/25 disabled:opacity-45 transition"
                            >
                              <Plug className="h-3 w-3" />
                              <span>연결 해제</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={busy || agentNeedsInstallOrUpdate}
                              title={
                                agentNeedsInstallOrUpdate
                                  ? '에이전트 설치 또는 업데이트가 필요합니다.'
                                  : undefined
                              }
                              onClick={() => {
                                if (needsPasswordPrompt) {
                                  setReconnectPasswordTarget(
                                    isPromptOpen ? null : host.hostId,
                                  );
                                  setReconnectPassword('');
                                } else {
                                  void handleHostAction(host.hostId, 'connect');
                                }
                              }}
                              className="inline-flex items-center gap-1 rounded-lg border border-emerald-400/50 bg-emerald-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-100 hover:bg-emerald-500/25 disabled:opacity-45 transition"
                            >
                              <PlugZap className="h-3 w-3" />
                              <span>연결</span>
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={busy || isDemo}
                            onClick={() => startEditHost(host)}
                            title={isDemo ? '데모 은하는 수정할 수 없습니다.' : '호스트 설정 수정'}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-600/70 bg-slate-800/70 px-2 py-1.5 text-[11px] font-semibold text-slate-200 hover:border-cyan-400/55 hover:text-cyan-100 disabled:opacity-45 transition"
                          >
                            <Pencil className="h-3 w-3" />
                            <span>수정</span>
                          </button>
                          <button
                            type="button"
                            disabled={busy || isDemo}
                            onClick={() =>
                              setDeleteConfirmHost({ hostId: host.hostId, label: host.label })
                            }
                            title={isDemo ? '데모 은하는 Demo Galaxies 토글로 해제하세요.' : '호스트 삭제'}
                            className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2 py-1.5 text-[11px] font-semibold text-rose-200 hover:bg-rose-500/25 disabled:opacity-45 transition"
                          >
                            <Trash2 className="h-3 w-3" />
                            <span>삭제</span>
                          </button>
                        </div>
                      )}
                    </div>

                    {!isLocal && isPromptOpen && (
                      <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-800/80">
                        <div className="relative flex-1 min-w-[180px]">
                          <Lock className="h-3 w-3 text-amber-300 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                          <input
                            type="password"
                            value={reconnectPassword}
                            onChange={(e) => setReconnectPassword(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && reconnectPassword && !busy) {
                                e.preventDefault();
                                void handleHostAction(
                                  host.hostId,
                                  agentNeedsInstallOrUpdate ? 'deploy' : 'connect',
                                  reconnectPassword,
                                );
                              }
                            }}
                            placeholder="SSH 비밀번호 입력 후 연결"
                            autoComplete="off"
                            className="w-full rounded-lg border border-amber-400/40 bg-slate-950/90 pl-7 pr-2.5 py-1 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-amber-400 focus:outline-none"
                          />
                        </div>
                        <button
                          type="button"
                          disabled={busy || !reconnectPassword || agentNeedsInstallOrUpdate}
                          title={
                            agentNeedsInstallOrUpdate
                              ? '에이전트 설치 또는 업데이트가 필요합니다.'
                              : undefined
                          }
                          onClick={() =>
                            void handleHostAction(host.hostId, 'connect', reconnectPassword)
                          }
                          className="rounded-lg border border-emerald-400/55 bg-emerald-500/20 px-3 py-1 text-[11px] font-semibold text-emerald-100 hover:bg-emerald-500/30 disabled:opacity-45 transition"
                        >
                          비밀번호로 연결
                        </button>
                        {host.os === 'linux' && (
                          <button
                            type="button"
                            disabled={busy || !reconnectPassword}
                            onClick={() =>
                              void handleHostAction(host.hostId, 'deploy', reconnectPassword)
                            }
                            className="rounded-lg border border-cyan-400/55 bg-cyan-500/20 px-3 py-1 text-[11px] font-semibold text-cyan-100 hover:bg-cyan-500/30 disabled:opacity-45 transition"
                          >
                            설치/업데이트 후 연결
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setReconnectPasswordTarget(null);
                            setReconnectPassword('');
                          }}
                          className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] text-slate-300 hover:text-slate-100 transition"
                        >
                          취소
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
                </div>

                <div className="pt-2 flex justify-center">
                  <button
                    type="button"
                    onClick={openRegisterView}
                    className="w-full inline-flex items-center justify-center gap-2 rounded-xl border border-dashed border-cyan-400/55 bg-cyan-500/10 px-4 py-2.5 text-xs font-bold text-cyan-100 transition hover:border-cyan-300/85 hover:bg-cyan-500/20"
                  >
                    <Plus className="h-4 w-4 text-cyan-300" />
                    <span>은하 호스트 등록하기</span>
                  </button>
                </div>
              </div>
            )
          )}
        </div>
      </div>

      {deleteConfirmHost && (
        <DeleteHostConfirmModal
          hostLabel={deleteConfirmHost.label}
          busy={busyHostId === deleteConfirmHost.hostId}
          onCancel={() => setDeleteConfirmHost(null)}
          onConfirm={() => {
            const targetId = deleteConfirmHost.hostId;
            void handleHostAction(targetId, 'remove').finally(() => {
              setDeleteConfirmHost(null);
            });
          }}
        />
      )}
    </div>
  );
}
