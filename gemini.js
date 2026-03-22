export async function evaluateAnswer(question, answer) {
  try {
    const response = await fetch('http://localhost:3001/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question, answer })
    })

    if (!response.ok) throw new Error('Server error')

    return await response.json()

  } catch (e) {
    console.error('Error:', e)
    return {
      score: 5,
      feedback: 'Server se connect nahi ho paya.',
      missing: 'N/A',
      ideal: 'N/A',
    }
  }
}