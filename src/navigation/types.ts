import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { EyeSide } from '../models/types';

export type RootStackParamList = {
  Splash: undefined;
  Home: undefined;
  PatientDetails: { patientId?: string }; // if editing existing, or empty for new
  Session: { sessionId: string };
  Camera: { sessionId: string; eyeSide: EyeSide };
  ImageReview: { imageId: string };
  Gallery: undefined;
  Settings: undefined;
};

export type AppNavigationProp = NativeStackNavigationProp<RootStackParamList>;
