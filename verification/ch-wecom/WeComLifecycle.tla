------------------------- MODULE WeComLifecycle -------------------------
EXTENDS Naturals, TLC

CONSTANTS AcceptOmittedAfterAppliedDisable, DisabledAccountOmitted,
          AllowTransientOwnershipReadFailures
ASSUME AcceptOmittedAfterAppliedDisable \in BOOLEAN
ASSUME DisabledAccountOmitted \in BOOLEAN
ASSUME AllowTransientOwnershipReadFailures \in BOOLEAN

OldStatuses == {"enabled", "revoked"}
NewStatuses == {"none", "binding_pending", "enabled", "disabled"}
RevokeModes == {"none", "retain", "clear"}
BindingPhases == {"none", "awaiting_credentials", "connecting",
                  "awaiting_challenge", "ready", "authorized"}
CredentialStates == {"present", "cleared"}
StatusViews == {"unknown", "partial", "unavailable", "running",
                "stopped", "omitted"}
OwnershipDecisions == {"unchecked", "unavailable", "conflict", "exclusive"}
BridgeModes == {"none", "challenge", "authorized"}
ProofKinds == {"none", "historical", "current"}
VARIABLES oldStatus, newStatus, revokeMode, bindingPhase, credentials,
          credentialBotMatchesTarget, nativeReceiverEnabled,
          nativeReceiverRunning, configApplied, statusView, statusComplete,
          ownershipDecision, bridgeMode, sdkAuthenticated, gatewayOnline,
          proof, consentGranted, scopedAcl, sessionAllowed, senderMapped,
          authEpoch, bridgeEpoch, ackCurrent, ackEpoch,
          staleFrameRejected, disableUsed

vars == <<oldStatus, newStatus, revokeMode, bindingPhase, credentials,
          credentialBotMatchesTarget, nativeReceiverEnabled,
          nativeReceiverRunning, configApplied, statusView, statusComplete,
          ownershipDecision, bridgeMode, sdkAuthenticated, gatewayOnline,
          proof, consentGranted, scopedAcl, sessionAllowed, senderMapped,
          authEpoch, bridgeEpoch, ackCurrent, ackEpoch,
          staleFrameRejected, disableUsed>>

Init ==
  /\ oldStatus = "enabled"
  /\ newStatus = "none"
  /\ revokeMode = "none"
  /\ bindingPhase = "authorized"
  /\ credentials = "present"
  /\ credentialBotMatchesTarget = TRUE
  /\ nativeReceiverEnabled = TRUE
  /\ nativeReceiverRunning = FALSE
  /\ configApplied = TRUE
  /\ statusView = "unknown"
  /\ statusComplete = FALSE
  /\ ownershipDecision = "unchecked"
  /\ bridgeMode = "authorized"
  /\ sdkAuthenticated = TRUE
  /\ gatewayOnline = TRUE
  /\ proof = "historical"
  /\ consentGranted = TRUE
  /\ scopedAcl = TRUE
  /\ sessionAllowed = TRUE
  /\ senderMapped = TRUE
  /\ authEpoch = 0
  /\ bridgeEpoch = 0
  /\ ackCurrent = FALSE
  /\ ackEpoch = 0
  /\ staleFrameRejected = FALSE
  /\ disableUsed = FALSE

RevokeRetainingLocalConfiguration ==
  /\ oldStatus = "enabled"
  /\ newStatus = "none"
  /\ authEpoch < 5
  /\ oldStatus' = "revoked"
  /\ revokeMode' = "retain"
  /\ bindingPhase' = "none"
  /\ bridgeMode' = "none"
  /\ sdkAuthenticated' = FALSE
  /\ gatewayOnline' = FALSE
  /\ proof' = "none"
  /\ consentGranted' = FALSE
  /\ scopedAcl' = FALSE
  /\ sessionAllowed' = FALSE
  /\ senderMapped' = FALSE
  /\ authEpoch' = authEpoch + 1
  /\ ackCurrent' = FALSE
  /\ ackEpoch' = 0
  /\ UNCHANGED <<newStatus, credentials, credentialBotMatchesTarget,
                  nativeReceiverEnabled, nativeReceiverRunning,
                  configApplied, statusView, statusComplete,
                  ownershipDecision, bridgeEpoch, staleFrameRejected,
                  disableUsed>>

RevokeClearingLocalCredentials ==
  /\ oldStatus = "enabled"
  /\ newStatus = "none"
  /\ authEpoch < 5
  /\ oldStatus' = "revoked"
  /\ revokeMode' = "clear"
  /\ bindingPhase' = "none"
  /\ credentials' = "cleared"
  /\ credentialBotMatchesTarget' = FALSE
  /\ bridgeMode' = "none"
  /\ sdkAuthenticated' = FALSE
  /\ gatewayOnline' = FALSE
  /\ proof' = "none"
  /\ consentGranted' = FALSE
  /\ scopedAcl' = FALSE
  /\ sessionAllowed' = FALSE
  /\ senderMapped' = FALSE
  /\ authEpoch' = authEpoch + 1
  /\ ackCurrent' = FALSE
  /\ ackEpoch' = 0
  /\ UNCHANGED <<newStatus, nativeReceiverEnabled,
                  nativeReceiverRunning, configApplied, statusView,
                  statusComplete, ownershipDecision, bridgeEpoch,
                  staleFrameRejected, disableUsed>>

RegisterNewConnection ==
  /\ oldStatus = "revoked"
  /\ newStatus = "none"
  /\ revokeMode \in {"retain", "clear"}
  /\ authEpoch < 5
  /\ newStatus' = "binding_pending"
  /\ bindingPhase' = IF revokeMode = "clear"
                       THEN "awaiting_credentials" ELSE "connecting"
  /\ authEpoch' = authEpoch + 1
  /\ bridgeMode' = "none"
  /\ sdkAuthenticated' = FALSE
  /\ gatewayOnline' = FALSE
  /\ proof' = "none"
  /\ consentGranted' = FALSE
  /\ scopedAcl' = FALSE
  /\ sessionAllowed' = FALSE
  /\ senderMapped' = FALSE
  /\ statusView' = "unknown"
  /\ statusComplete' = FALSE
  /\ ownershipDecision' = "unchecked"
  /\ ackCurrent' = FALSE
  /\ ackEpoch' = 0
  /\ UNCHANGED <<oldStatus, revokeMode, credentials,
                  credentialBotMatchesTarget, nativeReceiverEnabled,
                  nativeReceiverRunning, configApplied, bridgeEpoch,
                  staleFrameRejected, disableUsed>>

SaveApprovedBotCredentials ==
  /\ oldStatus = "revoked"
  /\ newStatus = "binding_pending"
  /\ revokeMode = "clear"
  /\ bindingPhase = "awaiting_credentials"
  /\ credentials = "cleared"
  /\ authEpoch < 5
  /\ credentials' = "present"
  /\ credentialBotMatchesTarget' = TRUE
  /\ nativeReceiverEnabled' = FALSE
  /\ configApplied' = TRUE
  /\ bindingPhase' = "connecting"
  /\ statusView' = "unknown"
  /\ statusComplete' = FALSE
  /\ ownershipDecision' = "unchecked"
  /\ UNCHANGED <<oldStatus, newStatus, revokeMode,
                  nativeReceiverRunning, bridgeMode, sdkAuthenticated,
                  gatewayOnline, proof, consentGranted, scopedAcl,
                  sessionAllowed, senderMapped, authEpoch, bridgeEpoch,
                  ackCurrent, ackEpoch, staleFrameRejected, disableUsed>>

StopNativeReceiver ==
  /\ nativeReceiverRunning
  /\ bridgeMode = "none"
  /\ nativeReceiverRunning' = FALSE
  /\ statusView' = "unknown"
  /\ statusComplete' = FALSE
  /\ ownershipDecision' = "unchecked"
  /\ UNCHANGED <<oldStatus, newStatus, revokeMode, bindingPhase,
                  credentials, credentialBotMatchesTarget,
                  nativeReceiverEnabled, configApplied, bridgeMode,
                  sdkAuthenticated, gatewayOnline, proof, consentGranted,
                  scopedAcl, sessionAllowed, senderMapped, authEpoch,
                  bridgeEpoch, ackCurrent, ackEpoch, staleFrameRejected,
                  disableUsed>>

NativeReceiverStarts ==
  /\ nativeReceiverEnabled
  /\ credentials = "present"
  /\ credentialBotMatchesTarget
  /\ ~nativeReceiverRunning
  /\ bridgeMode = "none"
  /\ newStatus = "none"
  /\ nativeReceiverRunning' = TRUE
  /\ statusView' = "running"
  /\ statusComplete' = TRUE
  /\ ownershipDecision' = "conflict"
  /\ UNCHANGED <<oldStatus, newStatus, revokeMode, bindingPhase,
                  credentials, credentialBotMatchesTarget,
                  nativeReceiverEnabled, configApplied, bridgeMode,
                  sdkAuthenticated, gatewayOnline, proof, consentGranted,
                  scopedAcl, sessionAllowed, senderMapped, authEpoch,
                  bridgeEpoch, ackCurrent, ackEpoch, staleFrameRejected,
                  disableUsed>>

ObserveRunningAccount ==
  /\ nativeReceiverRunning
  /\ statusView' = "running"
  /\ statusComplete' = TRUE
  /\ ownershipDecision' = "unchecked"
  /\ UNCHANGED <<oldStatus, newStatus, revokeMode, bindingPhase,
                  credentials, credentialBotMatchesTarget,
                  nativeReceiverEnabled, nativeReceiverRunning,
                  configApplied, bridgeMode, sdkAuthenticated,
                  gatewayOnline, proof, consentGranted, scopedAcl,
                  sessionAllowed, senderMapped, authEpoch, bridgeEpoch,
                  ackCurrent, ackEpoch, staleFrameRejected, disableUsed>>

ObserveStoppedAccount ==
  /\ credentials = "present"
  /\ credentialBotMatchesTarget
  /\ ~nativeReceiverRunning
  /\ (nativeReceiverEnabled \/ ~DisabledAccountOmitted)
  /\ statusView' = "stopped"
  /\ statusComplete' = TRUE
  /\ ownershipDecision' = "unchecked"
  /\ UNCHANGED <<oldStatus, newStatus, revokeMode, bindingPhase,
                  credentials, credentialBotMatchesTarget,
                  nativeReceiverEnabled, nativeReceiverRunning,
                  configApplied, bridgeMode, sdkAuthenticated,
                  gatewayOnline, proof, consentGranted, scopedAcl,
                  sessionAllowed, senderMapped, authEpoch, bridgeEpoch,
                  ackCurrent, ackEpoch, staleFrameRejected, disableUsed>>

ObserveOmittedDisabledAccount ==
  /\ credentials = "present"
  /\ credentialBotMatchesTarget
  /\ configApplied
  /\ ~nativeReceiverEnabled
  /\ DisabledAccountOmitted
  /\ ~nativeReceiverRunning
  /\ statusView' = "omitted"
  /\ statusComplete' = TRUE
  /\ ownershipDecision' = "unchecked"
  /\ UNCHANGED <<oldStatus, newStatus, revokeMode, bindingPhase,
                  credentials, credentialBotMatchesTarget,
                  nativeReceiverEnabled, nativeReceiverRunning,
                  configApplied, bridgeMode, sdkAuthenticated,
                  gatewayOnline, proof, consentGranted, scopedAcl,
                  sessionAllowed, senderMapped, authEpoch, bridgeEpoch,
                  ackCurrent, ackEpoch, staleFrameRejected, disableUsed>>

ObservePartialStatus ==
  /\ newStatus = "binding_pending"
  /\ AllowTransientOwnershipReadFailures
  /\ statusView' = "partial"
  /\ statusComplete' = FALSE
  /\ ownershipDecision' = "unchecked"
  /\ UNCHANGED <<oldStatus, newStatus, revokeMode, bindingPhase,
                  credentials, credentialBotMatchesTarget,
                  nativeReceiverEnabled, nativeReceiverRunning,
                  configApplied, bridgeMode, sdkAuthenticated,
                  gatewayOnline, proof, consentGranted, scopedAcl,
                  sessionAllowed, senderMapped, authEpoch, bridgeEpoch,
                  ackCurrent, ackEpoch, staleFrameRejected, disableUsed>>

ObserveUnavailableStatus ==
  /\ newStatus = "binding_pending"
  /\ AllowTransientOwnershipReadFailures
  /\ statusView' = "unavailable"
  /\ statusComplete' = FALSE
  /\ ownershipDecision' = "unchecked"
  /\ UNCHANGED <<oldStatus, newStatus, revokeMode, bindingPhase,
                  credentials, credentialBotMatchesTarget,
                  nativeReceiverEnabled, nativeReceiverRunning,
                  configApplied, bridgeMode, sdkAuthenticated,
                  gatewayOnline, proof, consentGranted, scopedAcl,
                  sessionAllowed, senderMapped, authEpoch, bridgeEpoch,
                  ackCurrent, ackEpoch, staleFrameRejected, disableUsed>>

CheckProviderOwnership ==
  /\ newStatus = "binding_pending"
  /\ ownershipDecision' =
       IF statusComplete /\ statusView = "running" THEN "conflict"
       ELSE IF statusComplete /\ statusView = "stopped" THEN "exclusive"
       ELSE IF statusComplete /\ statusView = "omitted"
               /\ configApplied /\ ~nativeReceiverEnabled
               /\ credentialBotMatchesTarget
               /\ AcceptOmittedAfterAppliedDisable
         THEN "exclusive"
       ELSE "unavailable"
  /\ UNCHANGED <<oldStatus, newStatus, revokeMode, bindingPhase,
                  credentials, credentialBotMatchesTarget,
                  nativeReceiverEnabled, nativeReceiverRunning,
                  configApplied, statusView, statusComplete, bridgeMode,
                  sdkAuthenticated, gatewayOnline, proof, consentGranted,
                  scopedAcl, sessionAllowed, senderMapped, authEpoch,
                  bridgeEpoch, ackCurrent, ackEpoch, staleFrameRejected,
                  disableUsed>>

StartChallengeBridge ==
  /\ oldStatus = "revoked"
  /\ newStatus = "binding_pending"
  /\ revokeMode \in {"retain", "clear"}
  /\ bindingPhase = "connecting"
  /\ credentials = "present"
  /\ credentialBotMatchesTarget
  /\ ownershipDecision = "exclusive"
  /\ statusComplete
  /\ statusView \in {"stopped", "omitted"}
  /\ ~nativeReceiverRunning
  /\ bridgeMode = "none"
  /\ sdkAuthenticated' = TRUE
  /\ gatewayOnline' = TRUE
  /\ bridgeMode' = "challenge"
  /\ IF revokeMode = "retain"
       THEN /\ proof' = "historical"
            /\ bindingPhase' = "ready"
       ELSE /\ proof' = "none"
            /\ bindingPhase' = "awaiting_challenge"
  /\ bridgeEpoch' = authEpoch
  /\ UNCHANGED <<oldStatus, newStatus, revokeMode, credentials,
                  credentialBotMatchesTarget, nativeReceiverEnabled,
                  nativeReceiverRunning, configApplied, statusView,
                  statusComplete, ownershipDecision, consentGranted,
                  scopedAcl, sessionAllowed, senderMapped, authEpoch,
                  ackCurrent, ackEpoch, staleFrameRejected, disableUsed>>

ProveCurrentPrivateChat ==
  /\ newStatus = "binding_pending"
  /\ bindingPhase = "awaiting_challenge"
  /\ bridgeMode = "challenge"
  /\ sdkAuthenticated
  /\ gatewayOnline
  /\ bridgeEpoch = authEpoch
  /\ proof' = "current"
  /\ bindingPhase' = "ready"
  /\ UNCHANGED <<oldStatus, newStatus, revokeMode, credentials,
                  credentialBotMatchesTarget, nativeReceiverEnabled,
                  nativeReceiverRunning, configApplied, statusView,
                  statusComplete, ownershipDecision, bridgeMode,
                  sdkAuthenticated, gatewayOnline, consentGranted,
                  scopedAcl, sessionAllowed, senderMapped, authEpoch,
                  bridgeEpoch, ackCurrent, ackEpoch, staleFrameRejected,
                  disableUsed>>

ConfirmNewAuthorization ==
  /\ newStatus = "binding_pending"
  /\ bindingPhase = "ready"
  /\ bridgeMode = "challenge"
  /\ sdkAuthenticated
  /\ gatewayOnline
  /\ proof \in {"historical", "current"}
  /\ oldStatus = "revoked"
  /\ authEpoch < 5
  /\ newStatus' = "enabled"
  /\ bindingPhase' = "authorized"
  /\ consentGranted' = TRUE
  /\ scopedAcl' = TRUE
  /\ sessionAllowed' = TRUE
  /\ senderMapped' = TRUE
  /\ bridgeMode' = "authorized"
  /\ authEpoch' = authEpoch + 1
  /\ gatewayOnline' = FALSE
  /\ ackCurrent' = FALSE
  /\ ackEpoch' = 0
  /\ UNCHANGED <<oldStatus, revokeMode, credentials,
                  credentialBotMatchesTarget, nativeReceiverEnabled,
                  nativeReceiverRunning, configApplied, statusView,
                  statusComplete, ownershipDecision, sdkAuthenticated,
                  proof, bridgeEpoch, staleFrameRejected, disableUsed>>

ReportAuthorizedEpoch ==
  /\ newStatus = "enabled"
  /\ bindingPhase = "authorized"
  /\ bridgeMode = "authorized"
  /\ sdkAuthenticated
  /\ ~nativeReceiverRunning
  /\ bridgeEpoch # authEpoch
  /\ bridgeEpoch' = authEpoch
  /\ gatewayOnline' = TRUE
  /\ UNCHANGED <<oldStatus, newStatus, revokeMode, bindingPhase,
                  credentials, credentialBotMatchesTarget,
                  nativeReceiverEnabled, nativeReceiverRunning,
                  configApplied, statusView, statusComplete,
                  ownershipDecision, bridgeMode, sdkAuthenticated, proof,
                  consentGranted, scopedAcl, sessionAllowed, senderMapped,
                  authEpoch, ackCurrent, ackEpoch, staleFrameRejected,
                  disableUsed>>

DisableNewConnection ==
  /\ newStatus = "enabled"
  /\ bindingPhase = "authorized"
  /\ ~disableUsed
  /\ authEpoch < 5
  /\ newStatus' = "disabled"
  /\ disableUsed' = TRUE
  /\ authEpoch' = authEpoch + 1
  /\ gatewayOnline' = FALSE
  /\ ackCurrent' = FALSE
  /\ ackEpoch' = 0
  /\ UNCHANGED <<oldStatus, revokeMode, bindingPhase, credentials,
                  credentialBotMatchesTarget, nativeReceiverEnabled,
                  nativeReceiverRunning, configApplied, statusView,
                  statusComplete, ownershipDecision, bridgeMode,
                  sdkAuthenticated, proof, consentGranted, scopedAcl,
                  sessionAllowed, senderMapped, bridgeEpoch,
                  staleFrameRejected>>

ReportFreshOnlineWhileDisabled ==
  /\ newStatus = "disabled"
  /\ bindingPhase = "authorized"
  /\ bridgeMode = "authorized"
  /\ sdkAuthenticated
  /\ consentGranted
  /\ scopedAcl
  /\ sessionAllowed
  /\ senderMapped
  /\ ~nativeReceiverRunning
  /\ bridgeEpoch # authEpoch
  /\ bridgeEpoch' = authEpoch
  /\ gatewayOnline' = TRUE
  /\ UNCHANGED <<oldStatus, newStatus, revokeMode, bindingPhase,
                  credentials, credentialBotMatchesTarget,
                  nativeReceiverEnabled, nativeReceiverRunning,
                  configApplied, statusView, statusComplete,
                  ownershipDecision, bridgeMode, sdkAuthenticated, proof,
                  consentGranted, scopedAcl, sessionAllowed, senderMapped,
                  authEpoch, ackCurrent, ackEpoch, staleFrameRejected,
                  disableUsed>>

ConfirmReEnable ==
  /\ newStatus = "disabled"
  /\ bindingPhase = "authorized"
  /\ consentGranted
  /\ scopedAcl
  /\ sessionAllowed
  /\ senderMapped
  /\ gatewayOnline
  /\ bridgeMode = "authorized"
  /\ bridgeEpoch = authEpoch
  /\ ~nativeReceiverRunning
  /\ authEpoch < 5
  /\ newStatus' = "enabled"
  /\ authEpoch' = authEpoch + 1
  /\ gatewayOnline' = FALSE
  /\ ackCurrent' = FALSE
  /\ ackEpoch' = 0
  /\ UNCHANGED <<oldStatus, revokeMode, bindingPhase, credentials,
                  credentialBotMatchesTarget, nativeReceiverEnabled,
                  nativeReceiverRunning, configApplied, statusView,
                  statusComplete, ownershipDecision, bridgeMode,
                  sdkAuthenticated, proof, consentGranted, scopedAcl,
                  sessionAllowed, senderMapped, bridgeEpoch,
                  staleFrameRejected, disableUsed>>

RejectStaleFrame ==
  /\ newStatus \in {"disabled", "enabled"}
  /\ bridgeMode = "authorized"
  /\ bridgeEpoch # authEpoch
  /\ ~ackCurrent
  /\ staleFrameRejected' = TRUE
  /\ UNCHANGED <<oldStatus, newStatus, revokeMode, bindingPhase,
                  credentials, credentialBotMatchesTarget,
                  nativeReceiverEnabled, nativeReceiverRunning,
                  configApplied, statusView, statusComplete,
                  ownershipDecision, bridgeMode, sdkAuthenticated,
                  gatewayOnline, proof, consentGranted, scopedAcl,
                  sessionAllowed, senderMapped, authEpoch, bridgeEpoch,
                  ackCurrent, ackEpoch, disableUsed>>

AcceptCurrentMessageAndReply ==
  /\ newStatus = "enabled"
  /\ bindingPhase = "authorized"
  /\ bridgeMode = "authorized"
  /\ sdkAuthenticated
  /\ gatewayOnline
  /\ consentGranted
  /\ scopedAcl
  /\ sessionAllowed
  /\ senderMapped
  /\ ~nativeReceiverRunning
  /\ bridgeEpoch = authEpoch
  /\ ~ackCurrent
  /\ ackCurrent' = TRUE
  /\ ackEpoch' = authEpoch
  /\ staleFrameRejected' = FALSE
  /\ UNCHANGED <<oldStatus, newStatus, revokeMode, bindingPhase,
                  credentials, credentialBotMatchesTarget,
                  nativeReceiverEnabled, nativeReceiverRunning,
                  configApplied, statusView, statusComplete,
                  ownershipDecision, bridgeMode, sdkAuthenticated,
                  gatewayOnline, proof, consentGranted, scopedAcl,
                  sessionAllowed, senderMapped, authEpoch, bridgeEpoch,
                  disableUsed>>

Next ==
  \/ RevokeRetainingLocalConfiguration
  \/ RevokeClearingLocalCredentials
  \/ RegisterNewConnection
  \/ SaveApprovedBotCredentials
  \/ StopNativeReceiver
  \/ NativeReceiverStarts
  \/ ObserveRunningAccount
  \/ ObserveStoppedAccount
  \/ ObserveOmittedDisabledAccount
  \/ ObservePartialStatus
  \/ ObserveUnavailableStatus
  \/ CheckProviderOwnership
  \/ StartChallengeBridge
  \/ ProveCurrentPrivateChat
  \/ ConfirmNewAuthorization
  \/ ReportAuthorizedEpoch
  \/ DisableNewConnection
  \/ ReportFreshOnlineWhileDisabled
  \/ ConfirmReEnable
  \/ RejectStaleFrame
  \/ AcceptCurrentMessageAndReply

Fairness ==
  /\ WF_vars(RevokeRetainingLocalConfiguration)
  /\ WF_vars(RevokeClearingLocalCredentials)
  /\ WF_vars(RegisterNewConnection)
  /\ WF_vars(SaveApprovedBotCredentials)
  /\ WF_vars(StopNativeReceiver)
  /\ WF_vars(ObserveRunningAccount)
  /\ WF_vars(ObserveStoppedAccount)
  /\ WF_vars(ObserveOmittedDisabledAccount)
  /\ WF_vars(CheckProviderOwnership)
  /\ SF_vars(StartChallengeBridge)
  /\ WF_vars(ProveCurrentPrivateChat)
  /\ WF_vars(ConfirmNewAuthorization)
  /\ WF_vars(ReportAuthorizedEpoch)
  /\ WF_vars(DisableNewConnection)
  /\ WF_vars(ReportFreshOnlineWhileDisabled)
  /\ WF_vars(ConfirmReEnable)
  /\ WF_vars(AcceptCurrentMessageAndReply)

Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK ==
  /\ oldStatus \in OldStatuses
  /\ newStatus \in NewStatuses
  /\ revokeMode \in RevokeModes
  /\ bindingPhase \in BindingPhases
  /\ credentials \in CredentialStates
  /\ credentialBotMatchesTarget \in BOOLEAN
  /\ nativeReceiverEnabled \in BOOLEAN
  /\ nativeReceiverRunning \in BOOLEAN
  /\ configApplied \in BOOLEAN
  /\ statusView \in StatusViews
  /\ statusComplete \in BOOLEAN
  /\ ownershipDecision \in OwnershipDecisions
  /\ bridgeMode \in BridgeModes
  /\ sdkAuthenticated \in BOOLEAN
  /\ gatewayOnline \in BOOLEAN
  /\ proof \in ProofKinds
  /\ consentGranted \in BOOLEAN
  /\ scopedAcl \in BOOLEAN
  /\ sessionAllowed \in BOOLEAN
  /\ senderMapped \in BOOLEAN
  /\ authEpoch \in 0..5
  /\ bridgeEpoch \in 0..5
  /\ ackCurrent \in BOOLEAN
  /\ ackEpoch \in 0..5
  /\ staleFrameRejected \in BOOLEAN
  /\ disableUsed \in BOOLEAN

NoDoubleOwnership == ~(bridgeMode # "none" /\ nativeReceiverRunning)
NoAclBeforeConsent == scopedAcl => consentGranted
NoEnableBeforeConsentAndMapping ==
  newStatus = "enabled" =>
    /\ consentGranted
    /\ scopedAcl
    /\ sessionAllowed
    /\ senderMapped
    /\ proof \in {"historical", "current"}
NoStaleEpochDelivery == ackCurrent => ackEpoch = authEpoch
NoOldTargetAfterNewRegistration == newStatus # "none" => oldStatus = "revoked"
ReadyRequiresAuthenticatedProof ==
  bindingPhase = "ready" =>
    /\ gatewayOnline
    /\ sdkAuthenticated
    /\ proof \in {"historical", "current"}
AuthorizationRequiresChallengeTransport ==
  bridgeMode = "challenge" => sdkAuthenticated

ClearReEnrollmentCompletes ==
  []((revokeMode = "clear" /\ newStatus # "none")
       => <> (newStatus = "enabled" /\ bindingPhase = "authorized"))

RetainedReEnrollmentCompletes ==
  []((revokeMode = "retain" /\ newStatus # "none")
       => <> (newStatus = "enabled" /\ bindingPhase = "authorized"))

AcknowledgedMessageAfterReEnable ==
  []((disableUsed /\ newStatus = "enabled" /\ ~ackCurrent)
       => <> ackCurrent)

=============================================================================
