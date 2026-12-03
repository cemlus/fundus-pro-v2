import React from 'react';
import { View, Text, StyleSheet, ActivityIndicator } from 'react-native';
import { useTheme } from '../theme';
import { MedicalCard } from './MedicalCard';
import { SecondaryButton } from './SecondaryButton';
import { StatusBadge } from './StatusBadge';
import { CaptureImage, DISEASE_CLASSES } from '../models/types';
import { parseClassification, formatPercent } from '../utils/enhancement';

export interface ClassificationCardProps {
  capture: CaptureImage;
  /** Re-runs the enhancement + classification pipeline for this capture. */
  onRun?: () => void;
}

/**
 * AI disease classification for one capture. The result comes from the same
 * backend request as glare removal, so its state follows enhancementStatus.
 */
export const ClassificationCard: React.FC<ClassificationCardProps> = ({ capture, onRun }) => {
  const { theme } = useTheme();
  const result = parseClassification(capture);
  const pending = capture.enhancementStatus === 'queued' || capture.enhancementStatus === 'processing';

  const message = (text: string, tone: 'muted' | 'warning' | 'danger' = 'muted', action?: string) => (
    <>
      <Text
        style={[
          styles.message,
          {
            color:
              tone === 'danger'
                ? theme.colors.danger
                : tone === 'warning'
                ? theme.colors.warning
                : theme.colors.textSecondary,
          },
        ]}
      >
        {text}
      </Text>
      {action && onRun ? (
        <SecondaryButton title={action} variant="outline" size="sm" onPress={onRun} style={{ marginTop: 12 }} />
      ) : null}
    </>
  );

  let body: React.ReactNode;
  let badge: React.ReactNode = null;

  if (pending) {
    body = (
      <View style={styles.row}>
        <ActivityIndicator size="small" color={theme.colors.primary} />
        <Text style={[styles.message, { color: theme.colors.textSecondary, marginLeft: 10 }]}>
          Removing glare and classifying… this can take up to a minute.
        </Text>
      </View>
    );
  } else if (capture.enhancementStatus === 'failed') {
    body = message(
      'Not classified: the analysis request failed. Check that the backend is running and reachable.',
      'danger',
      'Retry Analysis'
    );
  } else if (capture.enhancementStatus === 'not_started') {
    body = message('Not analysed yet.', 'muted', 'Run Analysis');
  } else if (!result) {
    // Enhanced before classification existed.
    body = message('This image was enhanced before classification was available.', 'muted', 'Run Classification');
  } else if (result.status === 'skipped') {
    badge = <StatusBadge status="low_quality" label="Not Classified" size="sm" />;
    body = message(result.reason || 'Glare rejected — recapture this eye.', 'danger');
  } else if (result.status === 'unavailable' || result.status === 'failed') {
    badge = <StatusBadge status="pending" label="Unavailable" size="sm" />;
    body = message(
      `Classification unavailable: ${result.reason || 'the model is not loaded on the backend.'}`,
      'warning',
      'Retry Analysis'
    );
  } else {
    const probs = result.probs;
    const ranked = probs
      ? [...DISEASE_CLASSES].sort((a, b) => (probs[b] ?? 0) - (probs[a] ?? 0))
      : [];
    badge = result.uncertain ? (
      <StatusBadge status="glare" label="Uncertain" size="sm" />
    ) : (
      <StatusBadge status="enhanced" label="Classified" size="sm" />
    );

    body = (
      <>
        <Text style={[styles.topLabel, { color: theme.colors.textMuted }]}>Most likely</Text>
        <Text style={[styles.topClass, { color: theme.colors.text }]}>
          {result.top}{' '}
          <Text style={{ color: result.uncertain ? theme.colors.warning : theme.colors.secondary }}>
            {formatPercent(result.topProb)}
          </Text>
        </Text>


        {result.uncertain && (
          <Text style={[styles.note, { color: theme.colors.warning }]}>
            Low confidence (below 60%): the models are not sure. Treat as inconclusive.
          </Text>
        )}
        {result.caution && (
          <Text style={[styles.note, { color: theme.colors.warning }]}>
            This image needed a large glare repair. Compare with the RAW image before relying on it.
          </Text>
        )}
        {result.modelsAgree === false && (
          <Text style={[styles.note, { color: theme.colors.textSecondary }]}>
            The ensemble's models disagree on the top class.
          </Text>
        )}

        <View style={styles.bars}>
          {ranked.map((cls) => {
            const p = probs?.[cls] ?? 0;
            const isTop = cls === result.top;
            return (
              <View key={cls} style={styles.barRow}>
                <Text style={[styles.barLabel, { color: isTop ? theme.colors.text : theme.colors.textSecondary }]}>
                  {cls}
                </Text>
                <View style={[styles.barTrack, { backgroundColor: theme.colors.surfaceHighlight }]}>
                  <View
                    style={[
                      styles.barFill,
                      {
                        width: `${Math.max(p * 100, 1)}%`,
                        backgroundColor: isTop
                          ? result.uncertain
                            ? theme.colors.warning
                            : theme.colors.primary
                          : theme.colors.borderHighlight,
                      },
                    ]}
                  />
                </View>
                <Text style={[styles.barValue, { color: theme.colors.textSecondary }]}>{formatPercent(p)}</Text>
              </View>
            );
          })}
        </View>

        {result.seconds != null && (
          <Text style={[styles.meta, { color: theme.colors.textMuted }]}>
            {result.models?.length ?? 0}-model ensemble · {result.seconds}s
          </Text>
        )}
      </>
    );
  }

  return (
    <MedicalCard variant="default" title="AI Disease Classification" headerRight={badge} style={styles.card}>
      <View style={{ marginTop: 8 }}>{body}</View>
      <Text style={[styles.disclaimer, { color: theme.colors.textMuted, borderTopColor: theme.colors.border }]}>
        Research model trained on clinic fundus-camera images (EDID dataset). Not validated on smartphone
        photographs. A screening aid only — not a diagnosis.
      </Text>
    </MedicalCard>
  );
};

const styles = StyleSheet.create({
  card: { marginBottom: 20, padding: 16 },
  row: { flexDirection: 'row', alignItems: 'center' },
  message: { fontSize: 13, lineHeight: 18, flexShrink: 1 },
  topLabel: { fontSize: 11, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.5 },
  topClass: { fontSize: 20, fontWeight: '800', marginTop: 2, marginBottom: 6 },
  note: { fontSize: 12, lineHeight: 17, marginBottom: 4 },
  bars: { marginTop: 10 },
  barRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 8 },
  barLabel: { width: 128, fontSize: 12, fontWeight: '600' },
  barTrack: { flex: 1, height: 8, borderRadius: 4, overflow: 'hidden', marginHorizontal: 8 },
  barFill: { height: '100%', borderRadius: 4 },
  barValue: { width: 46, fontSize: 11, textAlign: 'right' },
  meta: { fontSize: 11, marginTop: 4 },
  disclaimer: { fontSize: 11, lineHeight: 15, marginTop: 12, paddingTop: 10, borderTopWidth: 1 },
});
