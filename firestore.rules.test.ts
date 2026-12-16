// Phase 0 Security Test Specification for Mon Cahier Firestore Rules
// Verifies the Dirty Dozen payloads against firestore.rules

export const DIRTY_DOZEN_CASES = [
  { id: 1, name: 'Unauthenticated read on /users/{uid}', expected: 'PERMISSION_DENIED' },
  { id: 2, name: 'Unverified email creating a room', expected: 'PERMISSION_DENIED' },
  { id: 3, name: 'Spoofed ownerId on room create', expected: 'PERMISSION_DENIED' },
  { id: 4, name: 'Shadow field injection (isAdmin: true) on room create', expected: 'PERMISSION_DENIED' },
  { id: 5, name: 'ID Poisoning (>128 chars or invalid chars in roomId)', expected: 'PERMISSION_DENIED' },
  { id: 6, name: 'Forged createdAt timestamp != request.time', expected: 'PERMISSION_DENIED' },
  { id: 7, name: 'Non-member list query on /rooms', expected: 'PERMISSION_DENIED' },
  { id: 8, name: 'Join action adding stranger UID instead of request.auth.uid', expected: 'PERMISSION_DENIED' },
  { id: 9, name: 'Non-member reading /rooms/{roomId}/lessons/{lessonId}', expected: 'PERMISSION_DENIED' },
  { id: 10, name: 'Partner A writing Partner B attempt document', expected: 'PERMISSION_DENIED' },
  { id: 11, name: 'Mutating immutable createdBy/createdAt on lesson update', expected: 'PERMISSION_DENIED' },
  { id: 12, name: 'Mutating QcmAttempt after submitted == true', expected: 'PERMISSION_DENIED' },
  { id: 13, name: 'Blanket list or cross-user access or invalid sha256 key on chunkCache/notebookCache', expected: 'PERMISSION_DENIED' },
  { id: 14, name: 'Cross-user read/write or spoofed ownerId on /users/{userId}/jobs/{jobId}', expected: 'PERMISSION_DENIED' },
  { id: 15, name: 'Non-member reading/writing /rooms/{roomId}/zipLessons or mutating immutable zipLesson fields', expected: 'PERMISSION_DENIED' },
  { id: 16, name: 'Non-member accessing /pdfChunks or chunkIndex != chunkId spoofing', expected: 'PERMISSION_DENIED' },
];
