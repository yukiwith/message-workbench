-------------------------- MODULE ReenableFrame --------------------------
EXTENDS Naturals, TLC

CONSTANT UseAuthoritativeEpoch
ASSUME UseAuthoritativeEpoch \in BOOLEAN

VARIABLES connectionState, authorizationEpoch, readinessEpoch,
          runtimeCachedEpoch, gatewayOnline, consentGranted, scopedAcl,
          sessionAllowed, senderMapped, sdkAuthenticated,
          preFrameQueued, preFrameAcked,
          postFrameSent, postFramePending, postFrameEpoch, postFrameAcked,
          postFrameAckEpoch, heartbeatPending

vars == <<connectionState, authorizationEpoch, readinessEpoch,
          runtimeCachedEpoch, gatewayOnline, consentGranted, scopedAcl,
          sessionAllowed, senderMapped, sdkAuthenticated,
          preFrameQueued, preFrameAcked,
          postFrameSent, postFramePending, postFrameEpoch, postFrameAcked,
          postFrameAckEpoch, heartbeatPending>>

Init ==
  /\ connectionState = "disabled"
  /\ authorizationEpoch = 1
  /\ readinessEpoch = 0
  /\ runtimeCachedEpoch = 0
  /\ gatewayOnline = FALSE
  /\ consentGranted = TRUE
  /\ scopedAcl = TRUE
  /\ sessionAllowed = TRUE
  /\ senderMapped = TRUE
  /\ sdkAuthenticated = FALSE
  /\ preFrameQueued = FALSE
  /\ preFrameAcked = FALSE
  /\ postFrameSent = FALSE
  /\ postFramePending = FALSE
  /\ postFrameEpoch = 0
  /\ postFrameAcked = FALSE
  /\ postFrameAckEpoch = 0
  /\ heartbeatPending = FALSE

ReceivePreEnableFrame ==
  /\ connectionState = "disabled"
  /\ ~preFrameQueued
  /\ preFrameQueued' = TRUE
  /\ UNCHANGED <<connectionState, authorizationEpoch, readinessEpoch,
                  runtimeCachedEpoch, gatewayOnline, consentGranted,
                  scopedAcl, sessionAllowed, senderMapped, sdkAuthenticated,
                  preFrameAcked,
                  postFrameSent, postFramePending, postFrameEpoch,
                  postFrameAcked, postFrameAckEpoch, heartbeatPending>>

RejectPreEnableFrame ==
  /\ connectionState = "disabled"
  /\ preFrameQueued
  /\ ~preFrameAcked
  /\ preFrameQueued' = FALSE
  /\ UNCHANGED <<connectionState, authorizationEpoch, readinessEpoch,
                  runtimeCachedEpoch, gatewayOnline, consentGranted,
                  scopedAcl, sessionAllowed, senderMapped, sdkAuthenticated,
                  preFrameAcked,
                  postFrameSent, postFramePending, postFrameEpoch,
                  postFrameAcked, postFrameAckEpoch, heartbeatPending>>

ReportFreshOnlineForEnable ==
  /\ connectionState = "disabled"
  /\ consentGranted
  /\ scopedAcl
  /\ sessionAllowed
  /\ senderMapped
  /\ readinessEpoch # authorizationEpoch
  /\ readinessEpoch' = authorizationEpoch
  /\ runtimeCachedEpoch' = authorizationEpoch
  /\ gatewayOnline' = TRUE
  /\ sdkAuthenticated' = TRUE
  /\ UNCHANGED <<connectionState, authorizationEpoch, consentGranted,
                  scopedAcl, sessionAllowed, senderMapped, preFrameQueued,
                  preFrameAcked, postFrameSent, postFramePending,
                  postFrameEpoch, postFrameAcked, postFrameAckEpoch,
                  heartbeatPending>>

ConfirmEnable ==
  /\ connectionState = "disabled"
  /\ gatewayOnline
  /\ readinessEpoch = authorizationEpoch
  /\ consentGranted
  /\ scopedAcl
  /\ sessionAllowed
  /\ senderMapped
  /\ sdkAuthenticated
  /\ connectionState' = "enabled"
  /\ authorizationEpoch' = authorizationEpoch + 1
  /\ gatewayOnline' = FALSE
  /\ heartbeatPending' = TRUE
  /\ UNCHANGED <<readinessEpoch, runtimeCachedEpoch, consentGranted,
                  scopedAcl, sessionAllowed, senderMapped, sdkAuthenticated,
                  preFrameQueued,
                  preFrameAcked, postFrameSent, postFramePending,
                  postFrameEpoch, postFrameAcked, postFrameAckEpoch>>

DrainOldQueuedFrame ==
  /\ connectionState = "enabled"
  /\ preFrameQueued
  /\ ~preFrameAcked
  /\ preFrameQueued' = FALSE
  /\ UNCHANGED <<connectionState, authorizationEpoch, readinessEpoch,
                  runtimeCachedEpoch, gatewayOnline, consentGranted,
                  scopedAcl, sessionAllowed, senderMapped, sdkAuthenticated,
                  preFrameAcked,
                  postFrameSent, postFramePending, postFrameEpoch,
                  postFrameAcked, postFrameAckEpoch, heartbeatPending>>

ReceiveSinglePostEnableFrame ==
  /\ connectionState = "enabled"
  /\ heartbeatPending
  /\ ~postFrameSent
  /\ consentGranted
  /\ scopedAcl
  /\ sessionAllowed
  /\ senderMapped
  /\ sdkAuthenticated
  /\ postFrameSent' = TRUE
  /\ postFramePending' = TRUE
  /\ postFrameEpoch' = authorizationEpoch
  /\ UNCHANGED <<connectionState, authorizationEpoch, readinessEpoch,
                  runtimeCachedEpoch, gatewayOnline, consentGranted,
                  scopedAcl, sessionAllowed, senderMapped, sdkAuthenticated,
                  preFrameQueued,
                  preFrameAcked, postFrameAcked, postFrameAckEpoch,
                  heartbeatPending>>

ProcessSinglePostEnableFrame ==
  /\ connectionState = "enabled"
  /\ postFramePending
  /\ consentGranted
  /\ scopedAcl
  /\ sessionAllowed
  /\ senderMapped
  /\ sdkAuthenticated
  /\ IF UseAuthoritativeEpoch
       THEN /\ postFrameEpoch = authorizationEpoch
            /\ postFrameAcked' = TRUE
            /\ postFrameAckEpoch' = authorizationEpoch
       ELSE /\ postFrameAcked' = (runtimeCachedEpoch = authorizationEpoch)
            /\ postFrameAckEpoch' =
                 IF runtimeCachedEpoch = authorizationEpoch
                 THEN authorizationEpoch ELSE 0
  /\ postFramePending' = FALSE
  /\ UNCHANGED <<connectionState, authorizationEpoch, readinessEpoch,
                  runtimeCachedEpoch, gatewayOnline, consentGranted,
                  scopedAcl, sessionAllowed, senderMapped, sdkAuthenticated,
                  preFrameQueued,
                  preFrameAcked, postFrameSent, postFrameEpoch,
                  heartbeatPending>>

NextHeartbeat ==
  /\ connectionState = "enabled"
  /\ heartbeatPending
  /\ postFrameSent
  /\ ~postFramePending
  /\ runtimeCachedEpoch' = authorizationEpoch
  /\ gatewayOnline' = TRUE
  /\ heartbeatPending' = FALSE
  /\ UNCHANGED <<connectionState, authorizationEpoch, readinessEpoch,
                  consentGranted, scopedAcl, sessionAllowed, senderMapped,
                  sdkAuthenticated,
                  preFrameQueued, preFrameAcked, postFrameSent,
                  postFramePending, postFrameEpoch, postFrameAcked,
                  postFrameAckEpoch>>

Next ==
  \/ ReceivePreEnableFrame
  \/ RejectPreEnableFrame
  \/ ReportFreshOnlineForEnable
  \/ ConfirmEnable
  \/ DrainOldQueuedFrame
  \/ ReceiveSinglePostEnableFrame
  \/ ProcessSinglePostEnableFrame
  \/ NextHeartbeat

Fairness ==
  /\ WF_vars(ReceivePreEnableFrame)
  /\ WF_vars(RejectPreEnableFrame)
  /\ WF_vars(ReportFreshOnlineForEnable)
  /\ WF_vars(ConfirmEnable)
  /\ WF_vars(DrainOldQueuedFrame)
  /\ WF_vars(ReceiveSinglePostEnableFrame)
  /\ WF_vars(ProcessSinglePostEnableFrame)
  /\ WF_vars(NextHeartbeat)

Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK ==
  /\ connectionState \in {"disabled", "enabled"}
  /\ authorizationEpoch \in 0..2
  /\ readinessEpoch \in 0..2
  /\ runtimeCachedEpoch \in 0..2
  /\ gatewayOnline \in BOOLEAN
  /\ consentGranted \in BOOLEAN
  /\ scopedAcl \in BOOLEAN
  /\ sessionAllowed \in BOOLEAN
  /\ senderMapped \in BOOLEAN
  /\ sdkAuthenticated \in BOOLEAN
  /\ preFrameQueued \in BOOLEAN
  /\ preFrameAcked \in BOOLEAN
  /\ postFrameSent \in BOOLEAN
  /\ postFramePending \in BOOLEAN
  /\ postFrameEpoch \in 0..2
  /\ postFrameAcked \in BOOLEAN
  /\ postFrameAckEpoch \in 0..2
  /\ heartbeatPending \in BOOLEAN

PreEnableFrameNeverAcked == ~preFrameAcked
NoAckOutsideCurrentAuthorization ==
  postFrameAcked =>
    /\ connectionState = "enabled"
    /\ postFrameAckEpoch = authorizationEpoch
    /\ consentGranted
    /\ scopedAcl
    /\ sessionAllowed
    /\ senderMapped
SingleFrameReceivesAckBeforeHeartbeat ==
  [] (postFrameSent => <> postFrameAcked)

=============================================================================
